import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import {
  applyQueueMutation,
  type QueuedPrompt,
} from "@/lib/chat/queue-mutations";
import { admitQueuedPrompt } from "./queue-continuity";
import {
  applyIngressFoundation,
  enrollIngressFoundation,
} from "./ingress-attempt-foundation";
import * as schema from "./schema";

const rawPort = process.env.QUEUE_CONTINUITY_TEST_PORT;
const port = rawPort && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
const migrationDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "migrations",
);

// Only a new disposable localhost fixture DB. Never connect to POSTGRES_URL,
// Workflow World, SDK dispatch, an inference model or any external provider.
test.skipIf(!(port > 0 && port <= 65_535))(
  "first queue journal materialization does not bind a later reconstructed body; direct ingress must quarantine queue origin",
  async () => {
    const database = `entry_queue_intent_${crypto.randomUUID().replaceAll("-", "")}`;
    const opts = {
      host: "127.0.0.1",
      port,
      user: process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres",
      connect_timeout: 3,
      max: 2,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    let sql: ReturnType<typeof postgres> | undefined;
    let created = false;
    const oldPilot = process.env.ENTRY_CONTINUITY_SHADOW_USER_ID;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      const observer = postgres({ ...opts, database });
      sql = observer;
      const db = drizzle(observer, { schema });
      for (const name of (await readdir(migrationDir))
        .filter(
          (file) =>
            /^\d{4}_.*\.sql$/.test(file) && Number(file.slice(0, 4)) <= 106,
        )
        .sort()) {
        for (const statement of (
          await readFile(join(migrationDir, name), "utf8")
        ).split("--> statement-breakpoint"))
          if (statement.trim()) await observer.unsafe(statement);
      }
      await observer`insert into users(id,username,plan) values ('fixture-owner','owner','builder_monthly')`;
      await observer`insert into sessions(id,user_id,title) values ('fixture-session','fixture-owner','Fixture')`;
      await observer`insert into chats(id,session_id,title,status) values ('fixture-chat','fixture-session','Fixture','idle')`;
      process.env.ENTRY_CONTINUITY_SHADOW_USER_ID = "fixture-owner";
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db }));
      const { dequeueQueuedPromptWithAdmission: dequeue } =
        await import("@/app/workflows/chat-post-finish");
      const own = {
        chatId: "fixture-chat",
        sessionId: "fixture-session",
        userId: "fixture-owner",
      };
      const enrolled = await enrollIngressFoundation(db, {
        chatId: own.chatId,
        sessionId: own.sessionId,
        tenantId: own.userId,
      });
      expect(enrolled.kind).toBe("ready");
      if (enrolled.kind !== "ready")
        throw new Error("Fixture enrollment failed");

      const prompt: QueuedPrompt = {
        id: "queue-message",
        text: "Build original fixture",
        payload: { text: "Build original fixture" },
        modelId: "model-a",
        reasoningEffort: "low",
        createdAt: "2026-01-01T00:00:00Z",
      };
      const first = await admitQueuedPrompt(db, {
        ...own,
        prompt,
        clientSuppliedId: true,
        shadowEnabled: true,
        ingressFence: true,
      });
      expect(first).toMatchObject({
        kind: "accepted",
        receipt: { commandId: prompt.id, sequence: "1" },
      });
      const proveNoDirectAttempt = async () => {
        expect(
          await applyIngressFoundation(
            db,
            {
              type: "admit",
              scope: enrolled.scope,
              expectedRevision: 0,
              attemptId: "fixture-attempt",
              commandId: "fixture-command",
              userMessageId: prompt.id,
              mode: "new",
              payloadHash: "a".repeat(64),
            },
            { allowed: true, plan: "builder_monthly", isAdmin: false },
          ),
        ).toMatchObject({ outcome: "conflict", revision: 0 });
        expect(
          (
            await observer`select count(*)::int as n from chat_ingress_attempts where chat_id=${own.chatId}`
          )[0]?.n,
        ).toBe(0);
        expect(
          (
            await observer`select revision::text as rev from chat_ingress_attempt_heads where chat_id=${own.chatId}`
          )[0]?.rev,
        ).toBe("0");
      };
      const queueState = async () =>
        (
          await observer`select queued_prompts from chats where id=${own.chatId}`
        )[0]?.queued_prompts;
      const saved = async () =>
        (
          await observer`select parts,metadata from chat_messages where id=${prompt.id} and chat_id=${own.chatId}`
        )[0];
      const journal = async () =>
        observer`select kind,sequence::text,payload_hash,command_id,queue_after_count from chat_continuity_events where chat_id=${own.chatId} order by sequence`;
      await proveNoDirectAttempt();
      expect(
        (await dequeue(own.chatId, { ...own, kind: "interactive" })).dequeued
          ?.message.parts,
      ).toEqual([{ type: "text", text: prompt.text }]);
      expect(await queueState()).toBeNull();
      const original = await saved();
      const originalJournal = await journal();
      expect(originalJournal).toHaveLength(2);
      expect(originalJournal[1]).toMatchObject({
        kind: "queued_prompt_materialized",
        sequence: "2",
        command_id: prompt.id,
        queue_after_count: 0,
        payload_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      await proveNoDirectAttempt();

      // Synthesize the legacy state after a restored queue item and transcript
      // deletion. The edit itself uses the actual queue mutation helper. Its
      // writer retains the old logical ID. This is not a claim that every
      // production route permits or performs these actions in this order.
      const edit = applyQueueMutation(
        [prompt],
        {
          op: "edit",
          id: prompt.id,
          expectedText: prompt.text,
          text: "/plan different fixture",
        },
        false,
      );
      expect(edit.ok).toBe(true);
      if (!edit.ok) throw new Error("Fixture edit refused");
      await db.transaction(async (tx) => {
        await tx
          .select({ id: schema.chats.id })
          .from(schema.chats)
          .where(eq(schema.chats.id, own.chatId))
          .for("update");
        await tx
          .delete(schema.chatMessages)
          .where(eq(schema.chatMessages.id, prompt.id));
        await tx
          .update(schema.chats)
          .set({ queuedPrompts: edit.queued })
          .where(eq(schema.chats.id, own.chatId));
      });
      expect(await saved()).toBeUndefined();
      expect(await queueState()).toEqual(edit.queued);
      const restored = await dequeue(own.chatId, {
        ...own,
        kind: "interactive",
      });
      expect(restored.dequeued?.message.parts).toEqual([
        { type: "text", text: "/plan different fixture" },
      ]);
      expect(await queueState()).toBeNull();
      const current = await saved();
      expect(current?.parts).not.toEqual(original?.parts);
      // The current row has the newer exact body receipt. Its replacement
      // does not invalidate or update the old immutable V1 journal event.
      expect(original?.metadata?.queuedUserBodyV1).toMatch(/^[0-9a-f]{64}$/);
      expect(current?.metadata?.queuedUserBodyV1).toMatch(/^[0-9a-f]{64}$/);
      expect(current?.metadata?.queuedUserBodyV1).not.toBe(
        original?.metadata?.queuedUserBodyV1,
      );
      expect(await journal()).toEqual(originalJournal);
      // Original admission replay returns its historical acceptance, not
      // evidence that the reconstructed current body was the admitted body.
      expect(
        await admitQueuedPrompt(db, {
          ...own,
          prompt,
          clientSuppliedId: true,
          shadowEnabled: true,
          ingressFence: true,
        }),
      ).toMatchObject({
        kind: "accepted",
        receipt: first.kind === "accepted" ? first.receipt : undefined,
      });
      expect(
        await admitQueuedPrompt(db, {
          ...own,
          prompt: edit.queued[0]!,
          clientSuppliedId: true,
          shadowEnabled: true,
          ingressFence: true,
        }),
      ).toEqual({ kind: "conflict" });
      expect(await queueState()).toBeNull();
      expect(await journal()).toEqual(originalJournal);
      await proveNoDirectAttempt();
    } finally {
      if (oldPilot === undefined)
        delete process.env.ENTRY_CONTINUITY_SHADOW_USER_ID;
      else process.env.ENTRY_CONTINUITY_SHADOW_USER_ID = oldPilot;
      await sql?.end();
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end();
    }
  },
  20_000,
);
