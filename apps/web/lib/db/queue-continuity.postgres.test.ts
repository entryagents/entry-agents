import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";
import type { DrizzleClient } from "./client-impl";
import {
  admitQueuedPrompt,
  type QueueAdmissionOutcome,
} from "./queue-continuity";
import type { QueuedPrompt } from "@/lib/chat/queue-mutations";

// This intentionally cannot consume POSTGRES_URL or any remote host. Start a
// disposable localhost PostgreSQL instance with trust auth and pass its port.
const fixturePort = process.env.QUEUE_CONTINUITY_TEST_PORT;
const parsedPort =
  fixturePort && /^\d{1,5}$/.test(fixturePort) ? Number(fixturePort) : 0;
const testPort = parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 0;
const migrationDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "migrations",
);
const fixtureUser = process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres";

function promiseGate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
function controlledDb(
  db: DrizzleClient,
  after: () => Promise<void>,
): Pick<DrizzleClient, "transaction"> {
  return {
    transaction: (callback, config) =>
      db.transaction(async (tx) => {
        const result = await callback(tx);
        await after();
        return result;
      }, config),
  };
}
function command(id: string, overrides: Partial<QueuedPrompt> = {}) {
  return {
    chatId: "fixture-chat",
    sessionId: "fixture-session",
    userId: "fixture-user",
    clientSuppliedId: true,
    shadowEnabled: true,
    prompt: {
      id,
      text: `Prompt ${id}`,
      payload: { text: `Prompt ${id}`, nested: { a: 1, b: [2, 3] } },
      createdAt: "2026-01-01T00:00:00.000Z",
      modelId: null,
      reasoningEffort: null,
      ...overrides,
    },
  };
}
function receipt(result: QueueAdmissionOutcome) {
  expect(result.kind).toBe("accepted");
  if (result.kind !== "accepted" || !result.receipt)
    throw new Error("Missing receipt");
  return result.receipt;
}

test.skipIf(!testPort)(
  "actual PostgreSQL: queue journal commit order, rollback, lost acknowledgement and atomic snapshot",
  async () => {
    const database = `entry_continuity_${crypto.randomUUID().replaceAll("-", "")}`;
    const options = {
      host: "127.0.0.1",
      port: testPort,
      user: fixtureUser,
      max: 1,
      connect_timeout: 3,
      idle_timeout: 0,
    };
    const admin = postgres({ ...options, database: "postgres" });
    const clients: ReturnType<typeof postgres>[] = [];
    const gates: ReturnType<typeof promiseGate>[] = [];
    const pending: Promise<unknown>[] = [];
    let created = false;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      const connect = () => {
        const client = postgres({ ...options, database });
        clients.push(client);
        return client;
      };
      const a = connect(),
        b = connect(),
        observer = connect();
      const A = drizzle(a, { schema }),
        B = drizzle(b, { schema });
      const migrationFiles = (await readdir(migrationDir))
        .filter((name) => name.endsWith(".sql"))
        .sort();
      const migration = async (name: string) => {
        for (const statement of (
          await readFile(join(migrationDir, name), "utf8")
        ).split("--> statement-breakpoint")) {
          if (statement.trim()) await observer.unsafe(statement);
        }
      };
      for (const name of migrationFiles.filter(
        (name) => /^\d{4}_/.test(name) && Number(name.slice(0, 4)) < 103,
      ))
        await migration(name);
      await observer`insert into users (id,username) values ('fixture-user','fixture'),('other-user','other')`;
      await observer`insert into sessions (id,user_id,title) values ('fixture-session','fixture-user','Test')`;
      await observer`insert into chats (id,session_id,title) values ('fixture-chat','fixture-session','Test'),('legacy-only','fixture-session','Legacy')`;
      // Verify disabled code works even before the shadow tables exist.
      const legacy = await admitQueuedPrompt(A, {
        ...command("legacy"),
        chatId: "legacy-only",
        shadowEnabled: false,
      });
      expect(legacy.kind).toBe("accepted");
      await migration("0103_chat_continuity_shadow.sql");
      const pids = await Promise.all(
        [a, b, observer].map(
          (client) => client<{ pid: number }[]>`select pg_backend_pid() as pid`,
        ),
      );
      expect(new Set(pids.map((row) => row[0]?.pid)).size).toBe(3);
      const snapshot = async () => {
        const [row] = await observer<
          { ids: string[]; sequence: string }[]
        >`select coalesce((select jsonb_agg(item->>'id' order by n) from jsonb_array_elements(coalesce(c.queued_prompts,'[]'::jsonb)) with ordinality as q(item,n)),'[]'::jsonb) as ids,coalesce(h.last_sequence,0)::text as sequence from chats c left join chat_continuity_heads h on c.id=h.chat_id where c.id='fixture-chat'`;
        return row;
      };
      const blockedOnChat = async () => {
        for (let i = 0; i < 100; i++) {
          const [row] = await observer<
            { waiting: boolean }[]
          >`select wait_event_type='Lock' as waiting from pg_stat_activity where pid=${pids[1][0]!.pid}`;
          if (row?.waiting) return;
          await Bun.sleep(10);
        }
        throw new Error(
          "Expected second Postgres transaction to wait on chat lock",
        );
      };
      const enteredA = promiseGate();
      const enteredB = promiseGate();
      const goA = promiseGate();
      const goB = promiseGate();
      gates.push(goA, goB);
      const first = admitQueuedPrompt(
        controlledDb(A, async () => {
          enteredA.release();
          await goA.promise;
        }),
        command("first"),
      );
      pending.push(first);
      void first.catch(() => {});
      await Promise.race([
        enteredA.promise,
        first.then(() => {
          throw new Error("First writer returned before fixture hold");
        }),
      ]);
      const second = admitQueuedPrompt(
        controlledDb(B, async () => {
          enteredB.release();
          await goB.promise;
        }),
        command("second"),
      );
      pending.push(second);
      void second.catch(() => {});
      await blockedOnChat();
      expect(await snapshot()).toEqual({ ids: [], sequence: "0" });
      goA.release();
      expect(receipt(await first)).toEqual({
        commandId: "first",
        sequence: "1",
        queueAfterCount: 1,
      });
      await Promise.race([
        enteredB.promise,
        second.then(() => {
          throw new Error("Second writer returned before fixture hold");
        }),
      ]);
      expect(await snapshot()).toEqual({ ids: ["first"], sequence: "1" });
      goB.release();
      expect(receipt(await second)).toEqual({
        commandId: "second",
        sequence: "2",
        queueAfterCount: 2,
      });
      expect(await snapshot()).toEqual({
        ids: ["first", "second"],
        sequence: "2",
      });
      // Both queue and journal roll back; waiting successor reuses the aborted
      // sequence so committed receipts cannot leave a gap.
      const rollbackEntered = promiseGate();
      const rollbackGate = promiseGate();
      gates.push(rollbackGate);
      const rolled = admitQueuedPrompt(
        controlledDb(A, async () => {
          rollbackEntered.release();
          await rollbackGate.promise;
          throw new Error("fixture rollback");
        }),
        command("rolled"),
      );
      pending.push(rolled);
      void rolled.catch(() => {});
      await Promise.race([
        rollbackEntered.promise,
        rolled.then(() => {
          throw new Error("Rollback writer returned before fixture hold");
        }),
      ]);
      const successor = admitQueuedPrompt(B, command("successor"));
      pending.push(successor);
      void successor.catch(() => {});
      await blockedOnChat();
      expect(await snapshot()).toEqual({
        ids: ["first", "second"],
        sequence: "2",
      });
      rollbackGate.release();
      await expect(rolled).rejects.toThrow("fixture rollback");
      expect(receipt(await successor)).toEqual({
        commandId: "successor",
        sequence: "3",
        queueAfterCount: 3,
      });
      expect(await snapshot()).toEqual({
        ids: ["first", "second", "successor"],
        sequence: "3",
      });
      // Lost acknowledgement: re-submit same persisted ID+payload (different
      // key insertion order/timestamp), even after queue consumption/removal.
      const replay = command("first", {
        payload: { nested: { b: [2, 3], a: 1 }, text: "Prompt first" },
        createdAt: "2027-01-01T00:00:00.000Z",
      });
      expect(receipt(await admitQueuedPrompt(B, replay))).toEqual({
        commandId: "first",
        sequence: "1",
        queueAfterCount: 1,
      });
      await observer`update chats set queued_prompts=(select jsonb_agg(item) from jsonb_array_elements(queued_prompts) item where item->>'id' <> 'first') where id='fixture-chat'`;
      expect(receipt(await admitQueuedPrompt(A, replay))).toEqual({
        commandId: "first",
        sequence: "1",
        queueAfterCount: 1,
      });
      expect(
        await admitQueuedPrompt(
          A,
          command("first", { text: "different body" }),
        ),
      ).toEqual({ kind: "conflict" });
      for (const changed of [
        { modelId: "different-model" },
        { reasoningEffort: "high" },
        { payload: { text: "Prompt first", nested: { a: 1, b: [3, 2] } } },
      ])
        expect(await admitQueuedPrompt(A, command("first", changed))).toEqual({
          kind: "conflict",
        });
      expect(
        await admitQueuedPrompt(A, {
          ...command("cross-tenant"),
          userId: "other-user",
        }),
      ).toEqual({ kind: "not_found" });
      expect(await snapshot()).toEqual({
        ids: ["second", "successor"],
        sequence: "3",
      });
      const rows = await observer<
        {
          seq: string;
          command_id: string;
          tenant_id: string;
          payload_hash: string;
        }[]
      >`select sequence::text as seq,command_id,tenant_id,payload_hash from chat_continuity_events order by sequence`;
      expect(
        rows.map((row) => [row.seq, row.command_id, row.tenant_id]),
      ).toEqual([
        ["1", "first", "fixture-user"],
        ["2", "second", "fixture-user"],
        ["3", "successor", "fixture-user"],
      ]);
      expect(rows.every((row) => /^[0-9a-f]{64}$/.test(row.payload_hash))).toBe(
        true,
      );
      expect(JSON.stringify(rows)).not.toContain("Prompt first");
      // Verify old data persists and no journal is fabricated for the legacy queue.
      const [legacyRow] = await observer<
        { queued: boolean; head: boolean }[]
      >`select c.queued_prompts is not null as queued,h.chat_id is not null as head from chats c left join chat_continuity_heads h on c.id=h.chat_id where c.id='legacy-only'`;
      expect(legacyRow).toEqual({ queued: true, head: false });
      const oldDuplicate = await admitQueuedPrompt(A, {
        ...command("legacy"),
        chatId: "legacy-only",
      });
      expect(oldDuplicate.kind).toBe("accepted");
      expect(oldDuplicate).not.toHaveProperty("receipt");
      expect(await admitQueuedPrompt(A, command("x".repeat(257)))).toEqual({
        kind: "invalid",
      });
      expect(
        await admitQueuedPrompt(
          A,
          command("many-nodes", {
            payload: Array.from({ length: 100_001 }, () => 0),
          }),
        ),
      ).toEqual({ kind: "invalid" });
      let nested: unknown = "end";
      for (let i = 0; i < 80; i++) nested = { next: nested };
      expect(
        await admitQueuedPrompt(A, command("deep", { payload: nested })),
      ).toEqual({ kind: "invalid" });
      expect(
        await admitQueuedPrompt(A, {
          ...command("stale-session"),
          sessionId: "no-longer-owned",
        }),
      ).toEqual({ kind: "not_found" });
      // Actual public HTTP write path uses the same transaction. Keep the
      // chat marked running so this fixture cannot attempt a model workflow.
      await observer`insert into chats (id,session_id,title,status) values ('route-chat','fixture-session','Route','running')`;
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db: A }));
      mock.module("@/app/api/chat/_lib/chat-context", () => ({
        requireAuthenticatedUser: async () => ({
          ok: true,
          userId: "fixture-user",
        }),
        requireOwnedChatById: async () => ({
          ok: true,
          sessionRecord: { id: "fixture-session", kind: "interactive" },
          chat: { id: "route-chat", status: "running", activeStreamId: null },
        }),
      }));
      mock.module("@/lib/db/sessions", () => ({
        getChatById: async () => ({
          id: "route-chat",
          status: "running",
          activeStreamId: null,
        }),
      }));
      mock.module("@/lib/billing/managed-feature-access-server", () => ({
        getUserManagedFeatureAccess: async () => {
          throw new Error("Unexpected managed feature lookup");
        },
      }));
      const { POST } = await import("@/app/api/chat/[chatId]/queue/route");
      const post = (text: string) =>
        POST(
          new Request("https://fixture.invalid/api/chat/route-chat/queue", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: "route-id", text, payload: { text } }),
          }),
          { params: Promise.resolve({ chatId: "route-chat" }) },
        );
      const previousFlag = process.env.ENTRY_CONTINUITY_SHADOW_USER_ID;
      try {
        process.env.ENTRY_CONTINUITY_SHADOW_USER_ID = "fixture-user";
        const firstResponse = await post("Route synthetic prompt");
        expect(firstResponse.status).toBe(200);
        const accepted = await firstResponse.json();
        expect(Object.keys(accepted)).toEqual(["queued"]);
        expect(accepted.queued.map((p: QueuedPrompt) => p.id)).toEqual([
          "route-id",
        ]);
        const retry = await post("Route synthetic prompt");
        expect(retry.status).toBe(200);
        expect(await retry.json()).toEqual(accepted);
        expect((await post("Changed route payload")).status).toBe(409);
        const [routeReceipt] = await observer<
          { count: number; seq: string }[]
        >`select count(*)::int as count,max(sequence)::text as seq from chat_continuity_events where chat_id='route-chat'`;
        expect(routeReceipt).toEqual({ count: 1, seq: "1" });
      } finally {
        if (previousFlag === undefined)
          delete process.env.ENTRY_CONTINUITY_SHADOW_USER_ID;
        else process.env.ENTRY_CONTINUITY_SHADOW_USER_ID = previousFlag;
      }
      // A hard queue cap rejects a command without allocating an event.
      await observer`insert into chats (id,session_id,title,queued_prompts) values ('full-chat','fixture-session','Full',${observer.json(Array.from({ length: 20 }, (_, i) => ({ id: `existing-${i}`, text: `Prompt ${i}`, payload: { text: `Prompt ${i}` }, createdAt: "2026-01-01T00:00:00.000Z" })))})`;
      expect(
        await admitQueuedPrompt(B, {
          ...command("full-reject"),
          chatId: "full-chat",
        }),
      ).toEqual({ kind: "full" });
      const [fullHead] = await observer<
        { heads: number }[]
      >`select count(*)::int as heads from chat_continuity_heads where chat_id='full-chat'`;
      expect(fullHead).toEqual({ heads: 0 });
      // Ownership is checked and held under a session SHARE lock. A future
      // reassignment must wait rather than interleave with accepted writes.
      await observer`insert into chats (id,session_id,title) values ('owner-race','fixture-session','Owner race')`;
      const ownerGate = promiseGate();
      const ownerEntered = promiseGate();
      gates.push(ownerGate);
      const ownerWrite = admitQueuedPrompt(
        controlledDb(A, async () => {
          ownerEntered.release();
          await ownerGate.promise;
        }),
        { ...command("owner-command"), chatId: "owner-race" },
      );
      pending.push(ownerWrite);
      void ownerWrite.catch(() => {});
      await Promise.race([
        ownerEntered.promise,
        ownerWrite.then(() => {
          throw new Error("Owner writer returned before fixture hold");
        }),
      ]);
      const transfer =
        b`update sessions set user_id='other-user' where id='fixture-session'`.execute();
      pending.push(transfer);
      void transfer.catch(() => {});
      await blockedOnChat();
      ownerGate.release();
      expect(receipt(await ownerWrite)).toEqual({
        commandId: "owner-command",
        sequence: "1",
        queueAfterCount: 1,
      });
      await transfer;
      expect(
        await admitQueuedPrompt(A, {
          ...command("stale-owner"),
          chatId: "owner-race",
        }),
      ).toEqual({ kind: "not_found" });
      await observer`update sessions set user_id='fixture-user' where id='fixture-session'`;
      await observer`delete from chats where id='route-chat'`;
      const [deleted] = await observer<
        { heads: number; events: number }[]
      >`select (select count(*)::int from chat_continuity_heads where chat_id='route-chat') as heads,(select count(*)::int from chat_continuity_events where chat_id='route-chat') as events`;
      expect(deleted).toEqual({ heads: 0, events: 0 });
    } finally {
      for (const gate of gates) gate.release();
      await Promise.allSettled(pending);
      await Promise.allSettled(
        clients.map((client) => client.end({ timeout: 2 })),
      );
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end({ timeout: 2 });
    }
  },
  30_000,
);
