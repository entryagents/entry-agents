import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";
import type { WebAgentUIMessage } from "@/app/types";

const rawPort = process.env.QUEUE_CONTINUITY_TEST_PORT;
const port = rawPort && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
test.skipIf(!(port > 0 && port <= 65535))(
  "actual PostgreSQL checkpoint gates successor on committed scoped readback",
  async () => {
    const database = "entry_handoff_" + crypto.randomUUID().replaceAll("-", "");
    const opts = {
      host: "127.0.0.1",
      port,
      user: process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres",
      max: 4,
      connect_timeout: 3,
      idle_timeout: 0,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    let created = false;
    const clients: ReturnType<typeof postgres>[] = [];
    const origFetch = globalThis.fetch;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      const a = postgres({ ...opts, database }),
        observer = postgres({ ...opts, database });
      clients.push(a, observer);
      for (const name of (
        await readdir(join(import.meta.dirname, "migrations"))
      )
        .filter((n) => /^\d{4}_.*\.sql$/.test(n))
        .sort()) {
        for (const stmt of (
          await readFile(join(import.meta.dirname, "migrations", name), "utf8")
        ).split("--> statement-breakpoint"))
          if (stmt.trim()) await observer.unsafe(stmt);
      }
      const real = drizzle(a, { schema });
      let confirmationSeen = false;
      let failConfirmation = false;
      let loseAck = false;
      let afterCommit: (() => Promise<void>) | undefined;
      // Throw AFTER the real transaction commits, not before, to reproduce
      // lost transport acknowledgement. Never change the actual SQL scope.
      const baseTransaction = real.transaction.bind(real);
      const adapter = Object.assign(real, {
        transaction: async <T>(
          callback: Parameters<typeof real.transaction<T>>[0],
          config?: Parameters<typeof real.transaction<T>>[1],
        ) => {
          if (failConfirmation && confirmationSeen)
            throw new Error("synthetic readback outage");
          const result = await baseTransaction(callback, config);
          confirmationSeen = true;
          if (afterCommit) {
            const callback = afterCommit;
            afterCommit = undefined;
            await callback();
          }
          if (loseAck) {
            loseAck = false;
            throw new Error("synthetic commit acknowledgement lost");
          }
          return result;
        },
      });
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db: adapter }));
      const ledger = await import("@/lib/billing/credit-ledger");
      const events: string[] = [];
      mock.module("@/lib/billing/credit-ledger", () => ({
        ...ledger,
        releaseUserBillingTurn: async () => {
          events.push("release");
        },
      }));
      mock.module("workflow/api", () => ({
        start: async () => {
          events.push("start");
          return { runId: "successor" };
        },
        getRun: () => ({
          cancel: async () => {
            events.push("cancel");
          },
        }),
      }));
      globalThis.fetch = Object.assign(
        async () => {
          throw new Error("no network");
        },
        { preconnect: () => {} },
      );
      const { upsertChatMessageScoped, confirmContinuationCheckpointScoped } =
        await import("./sessions");
      const { continueAgentWorkflowSegmentStep } =
        await import("@/app/workflows/chat-post-finish");
      const scope = {
        userId: "owner",
        sessionId: "session",
        chatId: "chat",
        workflowRunId: "origin",
        assistantId: "assistant",
      };
      await observer`insert into users(id,username) values('owner','owner'),('other','other')`;
      await observer`insert into sessions(id,user_id,title) values('session','owner','fixture'),('other-session','other','other')`;
      await observer`insert into chats(id,session_id,title,active_stream_id,status,active_assistant_identity) values('chat','session','fixture','origin','running',${JSON.stringify({ workflowRunId: "origin", assistantMessageId: "assistant" })}::jsonb)`;
      const checkpoint: WebAgentUIMessage = {
        id: "assistant",
        role: "assistant",
        parts: [{ type: "text", text: "Synthetic durable output" }],
        metadata: { turnDurationMs: 25 },
      };
      const data = {
        id: checkpoint.id,
        chatId: "chat",
        role: "assistant" as const,
        parts: checkpoint,
        metadata: checkpoint.metadata,
      };
      const handoff = () =>
        continueAgentWorkflowSegmentStep({
          ...scope,
          currentWorkflowRunId: "origin",
          assistantId: "assistant",
          pendingAssistantResponse: checkpoint,
          requestUrl: "https://fixture.invalid",
          authSession: null,
          turnStartedAt: 1,
          nextStepOffset: 1,
        });
      expect(await confirmContinuationCheckpointScoped(data, scope)).toBe(
        "unconfirmed",
      );
      expect(
        await upsertChatMessageScoped(data, {
          workflowRunId: "origin",
          continuationScope: { ...scope, userId: "other" },
        }),
      ).toEqual({ status: "conflict" });
      expect(
        await upsertChatMessageScoped(data, {
          workflowRunId: "origin",
          continuationScope: { ...scope, assistantId: "foreign" },
        }),
      ).toEqual({ status: "conflict" });
      expect(
        await confirmContinuationCheckpointScoped(data, {
          ...scope,
          sessionId: "other-session",
        }),
      ).toBe("ownership_lost");
      expect(
        await confirmContinuationCheckpointScoped(data, {
          ...scope,
          workflowRunId: "other",
        }),
      ).toBe("ownership_lost");

      // Real zero-row insert (trigger) and real failed write are both unsafe.
      await observer.unsafe(
        "create function fixture_skip() returns trigger language plpgsql as $$ begin return null; end $$",
      );
      await observer.unsafe(
        "create trigger fixture_skip before insert on chat_messages for each row execute function fixture_skip()",
      );
      expect(await handoff()).toEqual({
        continued: false,
        checkpointUnconfirmed: true,
      });
      expect(events).toEqual([]);
      await observer.unsafe("drop trigger fixture_skip on chat_messages");
      await observer.unsafe(
        "create function fixture_fail() returns trigger language plpgsql as $$ begin raise exception 'fixture write failed'; end $$",
      );
      await observer.unsafe(
        "create trigger fixture_fail before insert on chat_messages for each row execute function fixture_fail()",
      );
      expect(await handoff()).toEqual({
        continued: false,
        checkpointUnconfirmed: true,
      });
      expect(events).toEqual([]);
      await observer.unsafe("drop trigger fixture_fail on chat_messages");

      // Lost readback after a real acknowledged insert must not transfer.
      confirmationSeen = false;
      failConfirmation = true;
      expect(await handoff()).toEqual({
        continued: false,
        checkpointUnconfirmed: true,
      });
      expect(events).toEqual([]);
      failConfirmation = false;
      expect(await confirmContinuationCheckpointScoped(data, scope)).toBe(
        "confirmed",
      );
      expect(
        await confirmContinuationCheckpointScoped(
          { ...data, metadata: { turnDurationMs: 26 } },
          scope,
        ),
      ).toBe("unconfirmed");
      expect(
        await confirmContinuationCheckpointScoped(
          {
            ...data,
            parts: {
              ...checkpoint,
              parts: [{ type: "text", text: "changed" }],
            },
          },
          scope,
        ),
      ).toBe("unconfirmed");
      expect(
        await confirmContinuationCheckpointScoped(
          { ...data, parts: { ...checkpoint, role: "user" } },
          scope,
        ),
      ).toBe("unconfirmed");
      // A real zero-row UPDATE with a different committed row cannot
      // masquerade as success; existing payload remains intact.
      await observer`update chat_messages set parts=${JSON.stringify({ ...checkpoint, parts: [{ type: "text", text: "older checkpoint" }] })}::jsonb where id='assistant'`;
      await observer.unsafe(
        "create trigger fixture_skip before update on chat_messages for each row execute function fixture_skip()",
      );
      expect(await handoff()).toEqual({
        continued: false,
        checkpointUnconfirmed: true,
      });
      expect(events).toEqual([]);
      await observer.unsafe("drop trigger fixture_skip on chat_messages");
      expect(
        await upsertChatMessageScoped(data, {
          workflowRunId: "origin",
          continuationScope: scope,
        }),
      ).toMatchObject({ status: "updated" });
      // Owner changed after commit and before readback: no transfer even
      // though old stream remains set.
      afterCommit = async () => {
        await observer`update chats set session_id='other-session' where id='chat'`;
      };
      expect(await handoff()).toEqual({
        continued: false,
        ownershipLost: true,
      });
      expect(events).toEqual([]);
      await observer`update chats set session_id='session' where id='chat'`;
      // If the legacy merge preserves existing text, the exact empty proposal
      // is not what would be committed; refuse instead of falsely confirming.
      const empty = { ...data, parts: { ...checkpoint, parts: [] } };
      expect(
        await upsertChatMessageScoped(empty, {
          workflowRunId: "origin",
          continuationScope: scope,
        }),
      ).toEqual({ status: "conflict" });
      expect(await confirmContinuationCheckpointScoped(data, scope)).toBe(
        "confirmed",
      );
      await observer`update chats set active_assistant_identity=${JSON.stringify({ workflowRunId: "origin", assistantMessageId: "different-assistant" })}::jsonb where id='chat'`;
      expect(await handoff()).toEqual({
        continued: false,
        ownershipLost: true,
      });
      expect(events).toEqual([]);
      await observer`update chats set active_assistant_identity=${JSON.stringify({ workflowRunId: "origin", assistantMessageId: "assistant" })}::jsonb where id='chat'`;
      await observer`update chats set status='cancelled' where id='chat'`;
      expect(await handoff()).toEqual({ continued: false });
      expect(events).toEqual([]);
      await observer`update chats set status='running' where id='chat'`;
      await observer`delete from chat_messages where id='assistant'`;
      confirmationSeen = false;
      loseAck = true;
      expect(await handoff()).toEqual({
        continued: true,
        nextRunId: "successor",
      });
      expect(events).toEqual(["release", "start"]);
      const [durable] =
        await observer`select c.active_stream_id,m.parts,m.metadata from chats c join chat_messages m on m.chat_id=c.id where c.id='chat' and m.id='assistant'`;
      expect(durable).toEqual({
        active_stream_id: "successor",
        parts: checkpoint,
        metadata: checkpoint.metadata,
      });
      // Reinvoking the old step after successful stream transfer cannot start another successor.
      expect(await handoff()).toEqual({ continued: false });
      expect(events).toEqual(["release", "start"]);
    } finally {
      globalThis.fetch = origFetch;
      await Promise.allSettled(clients.map((c) => c.end({ timeout: 2 })));
      if (created) await admin`drop database ${admin(database)} with (force)`;
      await admin.end({ timeout: 2 });
    }
  },
  60000,
);
