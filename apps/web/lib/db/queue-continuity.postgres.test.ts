import { expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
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
        c = connect(),
        observer = connect();
      const A = drizzle(a, { schema }),
        B = drizzle(b, { schema }),
        C = drizzle(c, { schema });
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
      // Real terminal writer must also work with the shadow flag absent before
      // either journal migration exists. The dynamic adapter controls actual
      // database transactions below; no production data or workflow calls.
      let terminalDb: Pick<DrizzleClient, "transaction"> = A;
      const terminalProxy = new Proxy(A, {
        get(target, key) {
          if (key === "transaction")
            return terminalDb.transaction.bind(terminalDb);
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db: terminalProxy }));
      const { upsertChatMessageAndClearActiveStream: settle } =
        await import("./sessions");
      const { dequeueQueuedPromptWithAdmission: dequeue } =
        await import("@/app/workflows/chat-post-finish");

      const savedFlag = process.env.ENTRY_CONTINUITY_SHADOW_USER_ID;
      delete process.env.ENTRY_CONTINUITY_SHADOW_USER_ID;
      try {
        await observer`insert into chats (id,session_id,title,status,active_stream_id) values ('legacy-terminal','fixture-session','Legacy terminal','running','legacy-run')`;
        const legacyFinal = await settle(
          {
            id: "legacy-assistant",
            chatId: "legacy-terminal",
            role: "assistant",
            parts: [{ type: "text", text: "Legacy synthetic answer" }],
          },
          "legacy-run",
          { finalizeStatus: "completed" },
        );
        expect(legacyFinal).toMatchObject({ chatFinalized: true });
        expect(legacyFinal).not.toHaveProperty("continuityReceipt");
        await observer`insert into chats (id,session_id,title,status,queued_prompts) values ('legacy-drain','fixture-session','Legacy drain','idle',${observer.json([{ id: "legacy-drain-id", text: "Legacy prompt", payload: { text: "Legacy prompt" }, createdAt: "2026-01-01T00:00:00Z" }])})`;
        expect(
          (
            await dequeue("legacy-drain", {
              sessionId: "fixture-session",
              userId: "fixture-user",
              kind: "interactive",
            })
          ).dequeued?.message.id,
        ).toBe("legacy-drain-id");
        // Legacy drain must not discard a queued command if an existing same-ID
        // row contains a different actual body. Prior code consumed the head
        // and launched against the previously stored text.
        const exactDrain = {
          sessionId: "fixture-session",
          userId: "fixture-user",
          kind: "interactive" as const,
        };
        const queueItem = {
          id: "queue-body-id",
          text: "Build the new fixture",
          payload: { text: "Build the new fixture" },
          modelId: "model-a",
          reasoningEffort: "low",
          createdAt: "2026-01-01T00:00:00Z",
        };
        const setExactQueue = async (entry: typeof queueItem) =>
          observer`update chats set queued_prompts=${observer.json([entry])} where id='legacy-drain'`;
        const exactQueue = async () =>
          (
            await observer`select queued_prompts from chats where id='legacy-drain'`
          )[0]?.queued_prompts;
        const exactSaved = async () =>
          (
            await observer`select parts,metadata from chat_messages where id='queue-body-id'`
          )[0];
        await setExactQueue(queueItem);
        await observer`insert into chat_messages (id,chat_id,role,parts) values ('queue-body-id','legacy-drain','user',${observer.json([{ type: "text", text: "Old /plan fixture" }])})`;
        const oldBody = await exactSaved();
        await expect(dequeue("legacy-drain", exactDrain)).rejects.toThrow(
          "Queued user message ID/body conflict",
        );
        expect(await exactQueue()).toEqual([queueItem]);
        expect(await exactSaved()).toEqual(oldBody);
        await observer`delete from chat_messages where id='queue-body-id'`;
        expect(
          (await dequeue("legacy-drain", exactDrain)).dequeued?.message.id,
        ).toBe(queueItem.id);
        expect(await exactQueue()).toBeNull();
        const currentBody = await exactSaved();
        expect(currentBody?.metadata?.queuedUserBodyV1).toMatch(
          /^[0-9a-f]{64}$/,
        );
        await setExactQueue({ ...queueItem, modelId: "model-b" });
        await expect(dequeue("legacy-drain", exactDrain)).rejects.toThrow(
          "Queued user message ID/body conflict",
        );
        expect(await exactQueue()).toEqual([
          { ...queueItem, modelId: "model-b" },
        ]);
        expect(await exactSaved()).toEqual(currentBody);
        await setExactQueue({ ...queueItem, reasoningEffort: "high" });
        await expect(dequeue("legacy-drain", exactDrain)).rejects.toThrow(
          "Queued user message ID/body conflict",
        );
        await setExactQueue(queueItem);
        expect(
          (await dequeue("legacy-drain", exactDrain)).dequeued?.message.id,
        ).toBe(queueItem.id);
        expect(await exactQueue()).toBeNull();
        expect(await exactSaved()).toEqual(currentBody);
      } finally {
        if (savedFlag !== undefined)
          process.env.ENTRY_CONTINUITY_SHADOW_USER_ID = savedFlag;
      }
      await migration("0103_chat_continuity_shadow.sql");
      // A genuine shape from the previous migration: populated shadow queue
      // and receipt, before the terminal kind/fields/index exist.
      const priorPayload = {
        text: "Prompt prior-id",
        nested: { a: 1, b: [2, 3] },
      };
      const priorHash = createHash("sha256")
        .update(
          JSON.stringify({
            kind: "queue_prompt_accepted",
            modelId: null,
            payload: { nested: { a: 1, b: [2, 3] }, text: "Prompt prior-id" },
            reasoningEffort: null,
            text: "Prompt prior-id",
            version: 1,
          }),
        )
        .digest("hex");
      await observer`insert into chats (id,session_id,title,queued_prompts) values ('prior-shadow','fixture-session','Prior shadow',${observer.json([{ id: "prior-id", text: "Prompt prior-id", payload: priorPayload, modelId: null, reasoningEffort: null, createdAt: "2026-01-01T00:00:00.000Z" }])})`;
      await observer`insert into chat_continuity_heads (chat_id,last_sequence) values ('prior-shadow',1)`;
      await observer`insert into chat_continuity_events (chat_id,sequence,tenant_id,version,kind,command_id,payload_hash,queue_after_count) values ('prior-shadow',1,'fixture-user',1,'queue_prompt_accepted','prior-id',${priorHash},1)`;
      await migration("0104_assistant_terminal_continuity.sql");
      // A second invocation is harmless for legacy migration reconciliation.
      await migration("0104_assistant_terminal_continuity.sql");
      expect(
        receipt(
          await admitQueuedPrompt(A, {
            ...command("prior-id"),
            chatId: "prior-shadow",
          }),
        ),
      ).toEqual({ commandId: "prior-id", sequence: "1", queueAfterCount: 1 });

      // A real terminal event produced with the 0104 schema must survive the
      // 0105 constraint expansion; no retroactive backfill is invented.
      const flagBeforeMigration = process.env.ENTRY_CONTINUITY_SHADOW_USER_ID;
      process.env.ENTRY_CONTINUITY_SHADOW_USER_ID = "fixture-user";
      try {
        await observer`insert into chats (id,session_id,title,status,active_stream_id) values ('pre0105-terminal','fixture-session','Before 0105','running','pre0105-run')`;
        const priorTerminal = {
          id: "pre0105-answer",
          chatId: "pre0105-terminal",
          role: "assistant" as const,
          parts: [{ type: "text", text: "Synthetic pre0105 answer" }],
        };
        expect(
          await settle(priorTerminal, "pre0105-run", {
            finalizeStatus: "completed",
          }),
        ).toMatchObject({ chatFinalized: true });
        await migration("0105_queued_prompt_materialization.sql");
        await migration("0105_queued_prompt_materialization.sql");
        expect(
          await settle(priorTerminal, "pre0105-run", {
            finalizeStatus: "completed",
          }),
        ).toMatchObject({ chatFinalized: true });
        const [priorTerminalEvent] = await observer<
          { count: number; seq: string }[]
        >`select count(*)::int as count,max(sequence)::text as seq from chat_continuity_events where chat_id='pre0105-terminal' and kind='assistant_terminal_settled'`;
        expect(priorTerminalEvent).toEqual({ count: 1, seq: "1" });
        expect(
          receipt(
            await admitQueuedPrompt(A, {
              ...command("prior-id"),
              chatId: "prior-shadow",
            }),
          ),
        ).toEqual({ commandId: "prior-id", sequence: "1", queueAfterCount: 1 });
      } finally {
        if (flagBeforeMigration === undefined)
          delete process.env.ENTRY_CONTINUITY_SHADOW_USER_ID;
        else process.env.ENTRY_CONTINUITY_SHADOW_USER_ID = flagBeforeMigration;
      }
      const pids = await Promise.all(
        [a, b, c, observer].map(
          (client) => client<{ pid: number }[]>`select pg_backend_pid() as pid`,
        ),
      );
      expect(new Set(pids.map((row) => row[0]?.pid)).size).toBe(4);
      const snapshot = async () => {
        const [row] = await observer<
          { ids: string[]; sequence: string }[]
        >`select coalesce((select jsonb_agg(item->>'id' order by n) from jsonb_array_elements(coalesce(c.queued_prompts,'[]'::jsonb)) with ordinality as q(item,n)),'[]'::jsonb) as ids,coalesce(h.last_sequence,0)::text as sequence from chats c left join chat_continuity_heads h on c.id=h.chat_id where c.id='fixture-chat'`;
        return row;
      };
      const blockedOnChat = async (pid = pids[1][0]!.pid) => {
        for (let i = 0; i < 100; i++) {
          const [row] = await observer<
            { waiting: boolean }[]
          >`select wait_event_type='Lock' as waiting from pg_stat_activity where pid=${pid}`;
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
      >`select sequence::text as seq,command_id,tenant_id,payload_hash from chat_continuity_events where chat_id='fixture-chat' order by sequence`;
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
      // Competing distinct producers share the same chat row/head, including
      // when a client-supplied queue ID equals the workflow run ID.
      await observer`insert into chats (id,session_id,title,status,active_stream_id,assistant_checkpoint_revision,active_assistant_identity) values ('terminal-race','fixture-session','Terminal race','running','same-id',7,${observer.json({ workflowRunId: "same-id", assistantMessageId: "stable-answer" })})`;
      const stableParts = [{ type: "text", text: "Stable synthetic answer" }];
      await observer`insert into chat_messages (id,chat_id,role,parts) values ('stable-answer','terminal-race','assistant',${observer.json(stableParts)})`;
      const finalMessage = {
        id: "stable-answer",
        chatId: "terminal-race",
        role: "assistant" as const,
        parts: stableParts,
      };
      const terminalSnapshot = async () => {
        const [row] = await observer<
          {
            ids: string[];
            sequence: string;
            status: string;
            revision: number;
            stream: string | null;
            answer: unknown;
          }[]
        >`select coalesce((select jsonb_agg(item->>'id' order by n) from jsonb_array_elements(coalesce(c.queued_prompts,'[]'::jsonb)) with ordinality q(item,n)),'[]'::jsonb) as ids, coalesce(h.last_sequence,0)::text as sequence,c.status,c.assistant_checkpoint_revision as revision,c.active_stream_id as stream,(select parts from chat_messages where chat_id=c.id and id='stable-answer') as answer from chats c left join chat_continuity_heads h on c.id=h.chat_id where c.id='terminal-race'`;
        return row;
      };
      const flagBeforeTerminal = process.env.ENTRY_CONTINUITY_SHADOW_USER_ID;
      process.env.ENTRY_CONTINUITY_SHADOW_USER_ID = "fixture-user";
      try {
        // Flag configured for another tenant never journals their settlement.
        await observer`insert into sessions (id,user_id,title) values ('other-session','other-user','Other')`;
        await observer`insert into chats (id,session_id,title,status,active_stream_id) values ('other-terminal','other-session','Other','running','other-run')`;
        expect(
          await settle(
            {
              id: "other-assistant",
              chatId: "other-terminal",
              role: "assistant",
              parts: [{ type: "text", text: "Other synthetic answer" }],
            },
            "other-run",
            { finalizeStatus: "completed" },
          ),
        ).toMatchObject({ chatFinalized: true });
        // An old pinned/legacy settlement replay never fabricates a new event.
        expect(
          await settle(
            {
              id: "legacy-assistant",
              chatId: "legacy-terminal",
              role: "assistant",
              parts: [{ type: "text", text: "Stale legacy replay" }],
            },
            "legacy-run",
            { finalizeStatus: "completed" },
          ),
        ).toMatchObject({ chatFinalized: true });
        const [unshadowed] = await observer<
          { heads: number; events: number }[]
        >`select (select count(*)::int from chat_continuity_heads where chat_id in ('other-terminal','legacy-terminal')) as heads,(select count(*)::int from chat_continuity_events where chat_id in ('other-terminal','legacy-terminal')) as events`;
        expect(unshadowed).toEqual({ heads: 0, events: 0 });
        const qHeld = promiseGate(),
          qRelease = promiseGate(),
          tHeld = promiseGate(),
          tRelease = promiseGate();
        gates.push(qRelease, tRelease);
        const q = admitQueuedPrompt(
          controlledDb(A, async () => {
            qHeld.release();
            await qRelease.promise;
          }),
          { ...command("same-id"), chatId: "terminal-race" },
        );
        pending.push(q);
        void q.catch(() => {});
        await Promise.race([
          qHeld.promise,
          q.then(() => {
            throw new Error("Queue did not hold");
          }),
        ]);
        terminalDb = controlledDb(B, async () => {
          tHeld.release();
          await tRelease.promise;
        });
        const t = settle(finalMessage, "same-id", {
          finalizeStatus: "completed",
        });
        pending.push(t);
        void t.catch(() => {});
        await blockedOnChat();
        expect(await terminalSnapshot()).toEqual({
          ids: [],
          sequence: "0",
          status: "running",
          revision: 7,
          stream: "same-id",
          answer: stableParts,
        });
        qRelease.release();
        expect(receipt(await q).sequence).toBe("1");
        await Promise.race([
          tHeld.promise,
          t.then(() => {
            throw new Error("Terminal did not hold");
          }),
        ]);
        expect(await terminalSnapshot()).toEqual({
          ids: ["same-id"],
          sequence: "1",
          status: "running",
          revision: 7,
          stream: "same-id",
          answer: stableParts,
        });
        tRelease.release();
        const final = await t;
        expect(final).toMatchObject({ chatFinalized: true });
        expect(final).not.toHaveProperty("continuityReceipt");
        expect(await terminalSnapshot()).toEqual({
          ids: ["same-id"],
          sequence: "2",
          status: "completed",
          revision: 7,
          stream: null,
          answer: stableParts,
        });
        terminalDb = A;
        const terminalEvents = await observer<
          {
            seq: string;
            kind: string;
            id: string;
            terminal: string | null;
            revision: number | null;
            assistant: string | null;
            queue_count: number | null;
            payload_hash: string;
          }[]
        >`select sequence::text as seq,kind,command_id as id,terminal_status as terminal,applied_checkpoint_revision as revision,assistant_message_id as assistant,queue_after_count as queue_count,payload_hash from chat_continuity_events where chat_id='terminal-race' order by sequence`;
        expect(
          terminalEvents.map(({ payload_hash: _, ...event }) => event),
        ).toEqual([
          {
            seq: "1",
            kind: "queue_prompt_accepted",
            id: "same-id",
            terminal: null,
            revision: null,
            assistant: null,
            queue_count: 1,
          },
          {
            seq: "2",
            kind: "assistant_terminal_settled",
            id: "same-id",
            terminal: "completed",
            revision: 7,
            assistant: "stable-answer",
            queue_count: null,
          },
        ]);
        const terminalMetadataHash = createHash("sha256")
          .update(
            JSON.stringify({
              version: 1,
              kind: "assistant_terminal_settled",
              workflowRunId: "same-id",
              assistantMessageId: "stable-answer",
              terminalStatus: "completed",
              appliedCheckpointRevision: 7,
            }),
          )
          .digest("hex");
        expect(terminalEvents[1]?.payload_hash).toBe(terminalMetadataHash);
        const replay = await settle(
          {
            ...finalMessage,
            parts: [{ type: "text", text: "Stale synthetic payload" }],
          },
          "same-id",
          { finalizeStatus: "completed" },
        );
        expect(replay).toMatchObject({
          chatFinalized: true,
          message: { parts: stableParts },
        });
        expect(
          await settle(finalMessage, "same-id", { finalizeStatus: "failed" }),
        ).toEqual({ status: "conflict" });
        expect(await terminalSnapshot()).toEqual({
          ids: ["same-id"],
          sequence: "2",
          status: "completed",
          revision: 7,
          stream: null,
          answer: stableParts,
        });
        // Reverse competitor order; aborted assistant finalization must roll
        // back text, status, head and event, and queue uses the next sequence.
        await observer`update chats set status='running',active_stream_id='failure-run',active_assistant_identity=${observer.json({ workflowRunId: "failure-run", assistantMessageId: "stable-answer" })} where id='terminal-race'`;
        const rollbackHeld = promiseGate(),
          rollbackRelease = promiseGate();
        gates.push(rollbackRelease);
        terminalDb = controlledDb(A, async () => {
          rollbackHeld.release();
          await rollbackRelease.promise;
          throw new Error("terminal rollback fixture");
        });
        const failedAttempt = settle(
          {
            ...finalMessage,
            parts: [{ type: "text", text: "Changed but rolled back" }],
          },
          "failure-run",
          { finalizeStatus: "failed" },
        );
        pending.push(failedAttempt);
        void failedAttempt.catch(() => {});
        await Promise.race([
          rollbackHeld.promise,
          failedAttempt.then(() => {
            throw new Error("Rollback terminal did not hold");
          }),
        ]);
        const qAfter = admitQueuedPrompt(B, {
          ...command("after-rollback"),
          chatId: "terminal-race",
        });
        pending.push(qAfter);
        void qAfter.catch(() => {});
        await blockedOnChat();
        expect(await terminalSnapshot()).toEqual({
          ids: ["same-id"],
          sequence: "2",
          status: "running",
          revision: 7,
          stream: "failure-run",
          answer: stableParts,
        });
        rollbackRelease.release();
        await expect(failedAttempt).rejects.toThrow(
          "terminal rollback fixture",
        );
        expect(receipt(await qAfter).sequence).toBe("3");
        expect(await terminalSnapshot()).toEqual({
          ids: ["same-id", "after-rollback"],
          sequence: "3",
          status: "running",
          revision: 7,
          stream: "failure-run",
          answer: stableParts,
        });
        terminalDb = A;
        expect(
          await settle(finalMessage, "old-run", { finalizeStatus: "failed" }),
        ).toEqual({ status: "conflict" });
        expect(
          await settle(finalMessage, "failure-run", {
            finalizeStatus: "failed",
            unconfirmedFailureNotice: "Synthetic confirmed failure notice",
          }),
        ).toMatchObject({ chatFinalized: true });
        const [failedEvent] = await observer<
          { seq: string; terminal: string; revision: number }[]
        >`select sequence::text as seq,terminal_status as terminal,applied_checkpoint_revision as revision from chat_continuity_events where chat_id='terminal-race' and command_id='failure-run'`;
        expect(failedEvent).toEqual({
          seq: "4",
          terminal: "failed",
          revision: 8,
        });
        expect(await terminalSnapshot()).toMatchObject({
          sequence: "4",
          status: "failed",
          stream: null,
          revision: 8,
        });
        const [count] = await observer<
          { count: number }[]
        >`select count(*)::int as count from chat_continuity_events where chat_id='terminal-race'`;
        expect(count).toEqual({ count: 4 });
        // Invalid terminal event metadata rejects at the DB, including nulls
        // which plain SQL CHECK comparisons would otherwise treat as unknown.
        await expect(
          observer`insert into chat_continuity_events (chat_id,sequence,tenant_id,version,kind,command_id,payload_hash,terminal_status,assistant_message_id) values ('terminal-race',99,'fixture-user',1,'assistant_terminal_settled','malformed',${"0".repeat(64)},'failed','stable-answer')`.execute(),
        ).rejects.toThrow();
      } finally {
        terminalDb = A;
        if (flagBeforeTerminal === undefined)
          delete process.env.ENTRY_CONTINUITY_SHADOW_USER_ID;
        else process.env.ENTRY_CONTINUITY_SHADOW_USER_ID = flagBeforeTerminal;
      }
      // Three actual producers contend on one chat. The normal queue starter
      // only dequeues after the terminal writer clears the active stream.
      await observer`insert into chats (id,session_id,title,status,active_stream_id) values ('materialization-race','fixture-session','Materialization','running','m-run')`;
      const expectedDrain = {
        sessionId: "fixture-session",
        userId: "fixture-user",
        kind: "interactive",
      };
      const mCommand = (id: string) => ({
        ...command(id),
        chatId: "materialization-race",
      });
      const mFinal = {
        id: "m-answer",
        chatId: "materialization-race",
        role: "assistant" as const,
        parts: [{ type: "text", text: "Synthetic response" }],
      };
      const materializedSnapshot = async () => {
        const [row] = await observer<
          {
            ids: string[];
            sequence: string;
            status: string;
            stream: string | null;
            users: string[];
          }[]
        >`select coalesce((select jsonb_agg(item->>'id' order by n) from jsonb_array_elements(coalesce(c.queued_prompts,'[]'::jsonb)) with ordinality q(item,n)),'[]'::jsonb) as ids,coalesce(h.last_sequence,0)::text as sequence,c.status,c.active_stream_id as stream,coalesce((select jsonb_agg(m.id order by m.id) from chat_messages m where m.chat_id=c.id and m.role='user'),'[]'::jsonb) as users from chats c left join chat_continuity_heads h on c.id=h.chat_id where c.id='materialization-race'`;
        return row;
      };
      const beforeMaterializationFlag =
        process.env.ENTRY_CONTINUITY_SHADOW_USER_ID;
      process.env.ENTRY_CONTINUITY_SHADOW_USER_ID = "fixture-user";
      try {
        const qHeld = promiseGate();
        const qRelease = promiseGate();
        const tHeld = promiseGate();
        const tRelease = promiseGate();
        const mHeld = promiseGate();
        const mRelease = promiseGate();
        gates.push(qRelease, tRelease, mRelease);
        const q = admitQueuedPrompt(
          controlledDb(A, async () => {
            qHeld.release();
            await qRelease.promise;
          }),
          mCommand("materialize-id"),
        );
        pending.push(q);
        void q.catch(() => {});
        await Promise.race([
          qHeld.promise,
          q.then(() => {
            throw new Error("Queue did not hold");
          }),
        ]);
        terminalDb = controlledDb(B, async () => {
          tHeld.release();
          await tRelease.promise;
        });
        const t = settle(mFinal, "m-run", { finalizeStatus: "completed" });
        pending.push(t);
        void t.catch(() => {});
        await blockedOnChat();
        terminalDb = controlledDb(C, async () => {
          mHeld.release();
          await mRelease.promise;
        });
        const m = dequeue("materialization-race", expectedDrain);
        pending.push(m);
        void m.catch(() => {});
        await blockedOnChat(pids[2][0]!.pid);
        expect(await materializedSnapshot()).toEqual({
          ids: [],
          sequence: "0",
          status: "running",
          stream: "m-run",
          users: [],
        });
        qRelease.release();
        expect(receipt(await q).sequence).toBe("1");
        await Promise.race([
          tHeld.promise,
          t.then(() => {
            throw new Error("Terminal did not hold");
          }),
        ]);
        expect(await materializedSnapshot()).toEqual({
          ids: ["materialize-id"],
          sequence: "1",
          status: "running",
          stream: "m-run",
          users: [],
        });
        tRelease.release();
        expect(await t).toMatchObject({ chatFinalized: true });
        await Promise.race([
          mHeld.promise,
          m.then(() => {
            throw new Error("Materialization did not hold");
          }),
        ]);
        expect(await materializedSnapshot()).toEqual({
          ids: ["materialize-id"],
          sequence: "2",
          status: "completed",
          stream: null,
          users: [],
        });
        mRelease.release();
        const materialized = await m;
        expect(materialized.dequeued?.message.id).toBe("materialize-id");
        expect(materialized).not.toHaveProperty("continuityReceipt");
        expect(await materializedSnapshot()).toEqual({
          ids: [],
          sequence: "3",
          status: "completed",
          stream: null,
          users: ["materialize-id"],
        });
        terminalDb = A;
        const events = await observer<
          {
            seq: string;
            kind: string;
            command_id: string;
            queue_after_count: number | null;
            payload_hash: string;
          }[]
        >`select sequence::text as seq,kind,command_id,queue_after_count,payload_hash from chat_continuity_events where chat_id='materialization-race' order by sequence`;
        expect(events.map(({ payload_hash: _, ...event }) => event)).toEqual([
          {
            seq: "1",
            kind: "queue_prompt_accepted",
            command_id: "materialize-id",
            queue_after_count: 1,
          },
          {
            seq: "2",
            kind: "assistant_terminal_settled",
            command_id: "m-run",
            queue_after_count: null,
          },
          {
            seq: "3",
            kind: "queued_prompt_materialized",
            command_id: "materialize-id",
            queue_after_count: 0,
          },
        ]);
        expect(events[2]?.payload_hash).toBe(
          createHash("sha256")
            .update(
              JSON.stringify({
                version: 1,
                kind: "queued_prompt_materialized",
                userMessageId: "materialize-id",
                queueAfterCount: 0,
              }),
            )
            .digest("hex"),
        );
        expect(JSON.stringify(events)).not.toContain("Prompt materialize-id");
        const restoredRaw = [
          {
            id: "materialize-id",
            text: "Prompt materialize-id",
            payload: {
              text: "Prompt materialize-id",
              nested: { a: 1, b: [2, 3] },
            },
            modelId: null,
            reasoningEffort: null,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ];
        expect(materialized.dequeued?.rawItem).toEqual(restoredRaw[0]);
        // Simulate the exact stored raw-item shape restored after workflow
        // launch failure. Re-dequeue consumes it but cannot certify a second
        // first insertion. A subsequent different ID receives a new sequence.
        await observer`update chats set queued_prompts=${observer.json(restoredRaw)} where id='materialization-race'`;
        expect(
          (await dequeue("materialization-race", expectedDrain)).dequeued
            ?.message.id,
        ).toBe("materialize-id");
        expect(await materializedSnapshot()).toEqual({
          ids: [],
          sequence: "3",
          status: "completed",
          stream: null,
          users: ["materialize-id"],
        });
        expect(await dequeue("materialization-race", expectedDrain)).toEqual({
          dequeued: null,
        });
        // A deleted user row reinserted by the same restored command still
        // has its historical first-materialization receipt. It must not
        // fail an otherwise valid removal through a duplicate insert.
        await observer`delete from chat_messages where id='materialize-id' and chat_id='materialization-race'`;
        await observer`update chats set queued_prompts=${observer.json(restoredRaw)} where id='materialization-race'`;
        expect(
          (await dequeue("materialization-race", expectedDrain)).dequeued
            ?.message.id,
        ).toBe("materialize-id");
        expect(await materializedSnapshot()).toEqual({
          ids: [],
          sequence: "3",
          status: "completed",
          stream: null,
          users: ["materialize-id"],
        });

        expect(
          receipt(await admitQueuedPrompt(A, mCommand("next-id"))).sequence,
        ).toBe("4");
        expect(
          (await dequeue("materialization-race", expectedDrain)).dequeued
            ?.message.id,
        ).toBe("next-id");
        expect(await materializedSnapshot()).toEqual({
          ids: [],
          sequence: "5",
          status: "completed",
          stream: null,
          users: ["materialize-id", "next-id"],
        });
        // Old persisted user rows are not retrospectively certified.
        await observer`update chats set queued_prompts=${observer.json([{ id: "old-saved-id", text: "Old", payload: { text: "Old" }, createdAt: "2026-01-01T00:00:00Z" }])} where id='materialization-race'`;
        await observer`insert into chat_messages (id,chat_id,role,parts) values ('old-saved-id','materialization-race','user',${observer.json([{ type: "text", text: "Old" }])})`;
        expect(
          (await dequeue("materialization-race", expectedDrain)).dequeued
            ?.message.id,
        ).toBe("old-saved-id");
        expect(await materializedSnapshot()).toMatchObject({
          ids: [],
          sequence: "5",
        });
        // Failed removal (a trigger suppresses the actual update) must never
        // commit the inserted user row or journal even inside the pilot.
        await observer`insert into chats (id,session_id,title,status) values ('remove-fail','fixture-session','Remove failure','idle')`;
        expect(
          receipt(
            await admitQueuedPrompt(A, {
              ...command("remove-fail-id"),
              chatId: "remove-fail",
            }),
          ).sequence,
        ).toBe("1");
        await observer.unsafe(
          "CREATE FUNCTION fixture_suppress_remove() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END; $$",
        );
        await observer.unsafe(
          "CREATE TRIGGER fixture_suppress_remove BEFORE UPDATE OF queued_prompts ON chats FOR EACH ROW WHEN (OLD.id='remove-fail') EXECUTE FUNCTION fixture_suppress_remove()",
        );
        await expect(dequeue("remove-fail", expectedDrain)).rejects.toThrow(
          "Queued prompt removal was not applied",
        );
        const [failedRemove] = await observer<
          { queue: number; users: number; events: number }[]
        >`select jsonb_array_length(queued_prompts) as queue,(select count(*)::int from chat_messages where id='remove-fail-id') as users,(select count(*)::int from chat_continuity_events where chat_id='remove-fail') as events from chats where id='remove-fail'`;
        expect(failedRemove).toEqual({ queue: 1, users: 0, events: 1 });
        // Roll back an actual first materialization after both mutations and
        // the append; waiting queue writer must reuse the uncommitted seq.
        expect(
          receipt(await admitQueuedPrompt(A, mCommand("roll-material")))
            .sequence,
        ).toBe("6");
        const rollHeld = promiseGate();
        const rollRelease = promiseGate();
        gates.push(rollRelease);
        terminalDb = controlledDb(A, async () => {
          rollHeld.release();
          await rollRelease.promise;
          throw new Error("materialization rollback fixture");
        });
        const rolled = dequeue("materialization-race", expectedDrain);
        pending.push(rolled);
        void rolled.catch(() => {});
        await Promise.race([
          rollHeld.promise,
          rolled.then(() => {
            throw new Error("Rollback did not hold");
          }),
        ]);
        const waiting = admitQueuedPrompt(B, mCommand("after-material-roll"));
        pending.push(waiting);
        void waiting.catch(() => {});
        await blockedOnChat();
        expect(await materializedSnapshot()).toMatchObject({
          ids: ["roll-material"],
          sequence: "6",
          users: ["materialize-id", "next-id", "old-saved-id"],
        });
        rollRelease.release();
        await expect(rolled).rejects.toThrow(
          "materialization rollback fixture",
        );
        expect(receipt(await waiting).sequence).toBe("7");
        expect(await materializedSnapshot()).toMatchObject({
          ids: ["roll-material", "after-material-roll"],
          sequence: "7",
          users: ["materialize-id", "next-id", "old-saved-id"],
        });
        terminalDb = A;
        expect(
          (await dequeue("materialization-race", expectedDrain)).dequeued
            ?.message.id,
        ).toBe("roll-material");
        expect(
          (await dequeue("materialization-race", expectedDrain)).dequeued
            ?.message.id,
        ).toBe("after-material-roll");
        expect(await materializedSnapshot()).toMatchObject({
          ids: [],
          sequence: "9",
        });
        // Managed plan gate remains authoritative before materialization.
        await observer`insert into sessions (id,user_id,title,kind) values ('managed-session','fixture-user','Managed','automation')`;
        await observer`insert into chats (id,session_id,title,status,queued_prompts) values ('managed-drain','managed-session','Managed drain','idle',${observer.json([{ id: "managed-id", text: "Managed synthetic", payload: { text: "Managed synthetic" }, createdAt: "2026-01-01T00:00:00Z" }])})`;
        const denied = await dequeue("managed-drain", {
          ...expectedDrain,
          sessionId: "managed-session",
          kind: "automation",
        });
        expect(denied.dequeued).toBeNull();
        expect(denied.blockedReason).toContain("active paid plan");
        const [managedState] = await observer<
          { queue: number; users: number; events: number }[]
        >`select jsonb_array_length(queued_prompts) as queue,(select count(*)::int from chat_messages where id='managed-id') as users,(select count(*)::int from chat_continuity_events where chat_id='managed-drain') as events from chats where id='managed-drain'`;
        expect(managedState).toEqual({ queue: 1, users: 0, events: 0 });
        // Simulated eligible managed owner, not a real account upgrade. Its
        // existing SHARE lock must prevent billing downgrade until the
        // materialization and journal commit, after acquiring session/chat.
        await observer`update users set is_admin=true where id='fixture-user'`;
        const managedHeld = promiseGate();
        const managedRelease = promiseGate();
        gates.push(managedRelease);
        terminalDb = controlledDb(A, async () => {
          managedHeld.release();
          await managedRelease.promise;
        });
        const managed = dequeue("managed-drain", {
          ...expectedDrain,
          sessionId: "managed-session",
          kind: "automation",
        });
        pending.push(managed);
        void managed.catch(() => {});
        await Promise.race([
          managedHeld.promise,
          managed.then(() => {
            throw new Error("Managed materialization did not hold");
          }),
        ]);
        const downgrade =
          b`update users set is_admin=false where id='fixture-user'`.execute();
        pending.push(downgrade);
        void downgrade.catch(() => {});
        await blockedOnChat();
        const [managedUncommitted] = await observer<
          { queue: number; users: number; events: number }[]
        >`select jsonb_array_length(queued_prompts) as queue,(select count(*)::int from chat_messages where id='managed-id') as users,(select count(*)::int from chat_continuity_events where chat_id='managed-drain') as events from chats where id='managed-drain'`;
        expect(managedUncommitted).toEqual({ queue: 1, users: 0, events: 0 });
        managedRelease.release();
        expect((await managed).dequeued?.message.id).toBe("managed-id");
        await downgrade;
        terminalDb = A;
        const [managedCommitted] = await observer<
          { queue: unknown; users: number; events: number; admin: boolean }[]
        >`select c.queued_prompts as queue,(select count(*)::int from chat_messages where id='managed-id') as users,(select count(*)::int from chat_continuity_events where chat_id='managed-drain') as events,(select is_admin from users where id='fixture-user') as admin from chats c where c.id='managed-drain'`;
        expect(managedCommitted).toEqual({
          queue: null,
          users: 1,
          events: 1,
          admin: false,
        });
        // Selected tenant does not change normal writers for other users, or
        // invent a receipt for the legacy pre-0103 materialization.
        await observer`insert into chats (id,session_id,title,status,queued_prompts) values ('other-drain','other-session','Other drain','idle',${observer.json([{ id: "other-drain-id", text: "Other", payload: { text: "Other" }, createdAt: "2026-01-01T00:00:00Z" }])})`;
        expect(
          (
            await dequeue("other-drain", {
              sessionId: "other-session",
              userId: "other-user",
              kind: "interactive",
            })
          ).dequeued?.message.id,
        ).toBe("other-drain-id");
        const [unshadowedDrain] = await observer<
          { heads: number; events: number; messages: number }[]
        >`select (select count(*)::int from chat_continuity_heads where chat_id in ('legacy-drain','other-drain')) as heads,(select count(*)::int from chat_continuity_events where chat_id in ('legacy-drain','other-drain')) as events,(select count(*)::int from chat_messages where id in ('legacy-drain-id','other-drain-id')) as messages`;
        expect(unshadowedDrain).toEqual({ heads: 0, events: 0, messages: 2 });

        await expect(
          observer`insert into chat_continuity_events (chat_id,sequence,tenant_id,version,kind,command_id,payload_hash,queue_after_count) values ('materialization-race',99,'fixture-user',1,'queued_prompt_materialized','bad-count',${"0".repeat(64)},-1)`.execute(),
        ).rejects.toThrow();
      } finally {
        terminalDb = A;
        if (beforeMaterializationFlag === undefined)
          delete process.env.ENTRY_CONTINUITY_SHADOW_USER_ID;
        else
          process.env.ENTRY_CONTINUITY_SHADOW_USER_ID =
            beforeMaterializationFlag;
      }
      // Design counterexample, not a new production writer: moving the
      // existing direct ingress queued marker into the message transaction
      // would hide startup from the unchanged Stop handler until commit.
      await observer`insert into chats (id,session_id,title,status) values ('hypothetical-direct','fixture-session','Hypothetical direct','idle')`;
      mock.module("@/app/api/chat/_lib/chat-context", () => ({
        requireAuthenticatedUser: async () => ({
          ok: true,
          userId: "fixture-user",
        }),
        requireOwnedChatById: async ({ chatId }: { chatId: string }) => {
          const [actual] = await observer<
            {
              status: string;
              activeStreamId: string | null;
              sessionId: string;
            }[]
          >`select status,active_stream_id as "activeStreamId",session_id as "sessionId" from chats where id=${chatId}`;
          return { ok: true, chat: actual };
        },
      }));
      mock.module("@/lib/automations/runner", () => ({
        markLinkedRunCancelledForChat: async () => {},
      }));
      mock.module("workflow/api", () => ({
        getRun: () => {
          throw new Error("No real workflow");
        },
      }));
      const { POST: stop } = await import("@/app/api/chat/[chatId]/stop/route");
      const stopRequest = () =>
        stop(
          new Request(
            "https://fixture.invalid/api/chat/hypothetical-direct/stop",
            {
              method: "POST",
              body: JSON.stringify({ expectedWorkflowRunId: null }),
            },
          ),
          { params: Promise.resolve({ chatId: "hypothetical-direct" }) },
        );
      const hypotheticalSnapshot = async () => {
        const [row] = await observer<
          { status: string; messages: number }[]
        >`select status,(select count(*)::int from chat_messages where chat_id=c.id) as messages from chats c where id='hypothetical-direct'`;
        return row;
      };
      const stopHeld = promiseGate(),
        stopRelease = promiseGate();
      gates.push(stopRelease);
      const hypotheticalInsert = a.begin(async (tx) => {
        // The hypothetical approach uses one locked transaction for these
        // two writes; the journal append would share this transaction too.
        await tx`update chats set status='queued',run_status_updated_at=now() where id='hypothetical-direct' and active_stream_id is null`;
        await tx`insert into chat_messages (id,chat_id,role,parts) values ('hypothetical-user','hypothetical-direct','user','[{"type":"text","text":"Synthetic prompt"}]'::jsonb)`;
        stopHeld.release();
        await stopRelease.promise;
      });
      pending.push(hypotheticalInsert);
      void hypotheticalInsert.catch(() => {});
      await Promise.race([
        stopHeld.promise,
        hypotheticalInsert.then(() => {
          throw new Error("Hypothetical direct insert did not hold");
        }),
      ]);
      expect(await hypotheticalSnapshot()).toEqual({
        status: "idle",
        messages: 0,
      });
      const missedStop = await stopRequest();
      expect(missedStop.status).toBe(200);
      expect(await missedStop.json()).toEqual({ success: true });
      stopRelease.release();
      await hypotheticalInsert;
      expect(await hypotheticalSnapshot()).toEqual({
        status: "queued",
        messages: 1,
      });
      // Positive control: same actual route cancels once the queued marker
      // is committed and visible. Do not claim cancellation if it saw idle.
      expect((await stopRequest()).status).toBe(200);
      expect(await hypotheticalSnapshot()).toEqual({
        status: "cancelled",
        messages: 1,
      });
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
