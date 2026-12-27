import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { ModelMessage } from "ai";
import * as schema from "../db/schema";
import { restoreCheckpointHistory } from "./continuation";
import { decodeCheckpointSummary } from "./helpers";

// Actual route/server/DB mutation counterexamples, not a production change.
// No POSTGRES_URL, provider, Workflow, network fetch or real model calls.
const portEnv = process.env.QUEUE_CONTINUITY_TEST_PORT;
const parsedPort = portEnv && /^\d{1,5}$/.test(portEnv) ? Number(portEnv) : 0;
const port = parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 0;
const fixtureUser = process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres";
const migrationDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "../db/migrations",
);

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

test.skipIf(!port)(
  "actual manual compaction route/server: duplicate summarization, stale publication and split notice write",
  async () => {
    const database = `entry_continuity_${crypto.randomUUID().replaceAll("-", "")}`;
    const opts = {
      host: "127.0.0.1",
      port,
      user: fixtureUser,
      max: 1,
      connect_timeout: 3,
      idle_timeout: 0,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    const clients: ReturnType<typeof postgres>[] = [];
    const outstanding: Promise<unknown>[] = [];
    const releases: ReturnType<typeof gate>[] = [];
    let created = false;
    const originalFetch = globalThis.fetch;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      const connect = () => {
        const client = postgres({ ...opts, database });
        clients.push(client);
        return client;
      };
      const sql = connect();
      const observer = connect();
      // Real Drizzle functions use this disposable DB, not the real client.
      const db = drizzle(sql, { schema });
      for (const name of (await readdir(migrationDir))
        .filter(
          (n) => /^\d{4}_.*\.sql$/.test(n) && Number(n.slice(0, 4)) <= 105,
        )
        .sort())
        for (const statement of (
          await readFile(join(migrationDir, name), "utf8")
        ).split("--> statement-breakpoint"))
          if (statement.trim()) await observer.unsafe(statement);
      await observer`insert into users(id,username) values ('fixture-owner','owner'),('fixture-other','other')`;
      await observer`insert into sessions(id,user_id,title) values ('fixture-session','fixture-owner','Fixture')`;
      await observer`insert into chats(id,session_id,title,status,model_id) values ('duplicate','fixture-session','Duplicate','idle','fixture-model'),('stale','fixture-session','Stale','idle','fixture-model'),('notice-fail','fixture-session','Notice failure','idle','fixture-model')`;
      const seedMessage = async (chatId: string, index: number) => {
        const role = index % 2 === 0 ? "user" : "assistant";
        const text =
          `Synthetic ${chatId} ${index}: ` +
          "fixture context evidence file.ts command output ".repeat(240);
        await observer`insert into chat_messages(id,chat_id,role,parts,created_at) values (${`${chatId}-${index}`},${chatId},${role},${observer.json([{ type: "text", text }])},${new Date(Date.UTC(2026, 0, 1, 0, 0, index))})`;
      };
      for (const chatId of ["duplicate", "stale", "notice-fail"])
        for (let i = 0; i < 8; i++) await seedMessage(chatId, i);
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db }));
      let caller = "fixture-owner";
      mock.module("@/lib/session/get-server-session", () => ({
        getServerSession: async () => ({ user: { id: caller } }),
      }));
      mock.module("workflow/api", () => ({
        getRun: () => ({ status: Promise.resolve("running") }),
      }));
      const realAi = await import("ai");
      const realAgent = await import("@entry-agents/agent");
      type Job = {
        entered: ReturnType<typeof gate>;
        release: ReturnType<typeof gate>;
        summary: string;
      };
      const jobs: Job[] = [];
      let modelCalls = 0;
      const job = (summary: string) => {
        const entry = { entered: gate(), release: gate(), summary };
        jobs.push(entry);
        releases.push(entry.release);
        return entry;
      };
      mock.module("ai", () => ({
        ...realAi,
        generateText: async () => {
          const current = jobs[modelCalls++];
          if (!current) throw new Error("Unexpected summarization call");
          current.entered.release();
          await current.release.wait;
          return { text: current.summary };
        },
      }));
      mock.module("@entry-agents/agent", () => ({
        ...realAgent,
        sharedProvider: () => ({}),
        resolveGatewayProtocol: () => undefined,
        isScaleDownConfigured: () => false,
        // Deterministically enter the actual Tier 2 path, no provider or
        // Tier 1 heuristics required to prove shared publication behavior.
        compactMessagesWithStats: ({
          messages,
        }: {
          messages: ModelMessage[];
        }) => ({
          messages,
          didCompact: false,
          needsCheckpointSummary: true,
          protectedTailStart: 6,
          preTokens: 50_000,
          postTokens: 49_000,
          contextWindow: 100_000,
        }),
      }));
      mock.module("@/app/api/chat/_lib/model-selection", () => ({
        resolveChatModelSelection: async () => ({
          id: "fixture-model",
          gatewayProtocols: {},
          gatewayOwnedBy: undefined,
        }),
      }));
      mock.module("@/app/config", () => ({ webAgent: { tools: {} } }));
      mock.module("@/lib/models-with-context", () => ({
        fetchAvailableLanguageModels: async () => [
          { id: "fixture-model", context_window: 100_000 },
        ],
        resolveGatewayModel: async () => ({}),
      }));
      globalThis.fetch = (async () => {
        throw new Error("Network fetch is forbidden in compaction fixture");
      }) as unknown as typeof fetch;
      const { POST } =
        await import("@/app/api/sessions/[sessionId]/chats/[chatId]/compact/route");
      const { getLatestCompactionCheckpoint } =
        await import("../db/compaction-checkpoints");
      const {
        getChatMessages,
        setChatRunStatus,
        claimChatActiveStreamIdWithStatus,
        claimChatActiveStreamAndMarkRunning,
        upsertChatMessageScoped,
      } = await import("../db/sessions");
      const { compactAndCheckpointStep } =
        await import("@/app/workflows/chat-compaction");
      const post = (chatId: string, focus?: string) =>
        POST(
          new Request(
            `https://fixture.invalid/api/sessions/fixture-session/chats/${chatId}/compact`,
            {
              method: "POST",
              body: JSON.stringify(focus ? { focus } : {}),
            },
          ),
          { params: Promise.resolve({ sessionId: "fixture-session", chatId }) },
        );
      const track = <T>(p: Promise<T>) => {
        outstanding.push(p);
        void p.catch(() => {});
        return p;
      };
      const awaitJob = async (j: Job, p: Promise<unknown>) => {
        await Promise.race([
          j.entered.wait,
          p.then(() => {
            throw new Error(
              "Route completed without entering injected summarizer",
            );
          }),
        ]);
      };
      const snapshot = async (chatId: string) => {
        const [row] = await observer<
          {
            checkpoints: number;
            notices: number;
            events: number;
            status: string;
            stream: string | null;
            assistantRevision: number;
          }[]
        >`select
          (select count(*)::int from compaction_checkpoints k where k.chat_id=c.id) as checkpoints,
          (select count(*)::int from chat_messages m where m.chat_id=c.id and m.parts->'metadata'->>'isCompactionNotice'='true') as notices,
          (select count(*)::int from compaction_events e where e.chat_id=c.id) as events,c.status,c.active_stream_id as stream,c.assistant_checkpoint_revision as "assistantRevision"
          from chats c where c.id=${chatId}`;
        return row;
      };
      // Actual auth/ownership route: no model invocation for a foreign user.
      caller = "fixture-other";
      expect((await post("duplicate")).status).toBe(403);
      expect(modelCalls).toBe(0);
      caller = "fixture-owner";

      // Both actual POSTs read the same idle chat and no latest checkpoint,
      // then reach separate summarizer invocations before either can finish.
      const j1 = job("Summary A: synthetic older facts."),
        j2 = job("Summary B: synthetic older facts.");
      const p1 = track(post("duplicate"));
      await awaitJob(j1, p1);
      const p2 = track(post("duplicate"));
      await awaitJob(j2, p2);
      expect(modelCalls).toBe(2);
      expect(await snapshot("duplicate")).toEqual({
        checkpoints: 0,
        notices: 0,
        events: 0,
        status: "idle",
        stream: null,
        assistantRevision: 0,
      });
      j2.release.release();
      const response2 = await p2;
      expect(response2.status).toBe(200);
      expect(await response2.json()).toMatchObject({
        compacted: true,
        summaryText: j2.summary,
      });
      expect(await snapshot("duplicate")).toMatchObject({
        checkpoints: 1,
        notices: 1,
        events: 1,
      });
      j1.release.release();
      const response1 = await p1;
      expect(response1.status).toBe(200);
      expect(await response1.json()).toMatchObject({
        compacted: true,
        summaryText: j1.summary,
      });
      expect(await snapshot("duplicate")).toMatchObject({
        checkpoints: 2,
        notices: 2,
        events: 2,
      });
      const lastDuplicate = await getLatestCompactionCheckpoint("duplicate");
      expect(lastDuplicate?.compactedUpToMessageId).toBe("duplicate-5");
      expect(lastDuplicate?.summaryText).toContain(j1.summary);
      // Identical boundary ID is treated as evidence of unchanged source
      // even after the actual scoped assistant-message writer edits prefix.
      expect(
        await upsertChatMessageScoped({
          id: "duplicate-1",
          chatId: "duplicate",
          role: "assistant",
          parts: [{ type: "text", text: "NEW SYNTHETIC PREFIX FACT" }],
        }),
      ).toMatchObject({ status: "updated" });
      expect(await (await post("duplicate")).json()).toMatchObject({
        compacted: false,
        reason: "Conversation is already compacted up to date.",
      });
      expect(modelCalls).toBe(2);
      const raw = await getChatMessages("duplicate");
      const normalized = raw.filter((row) => !row.id.startsWith("compact_"));
      const restored = restoreCheckpointHistory(
        normalized.map((row) => ({ id: row.id, role: row.role })),
        {
          ...decodeCheckpointSummary(lastDuplicate!.summaryText),
          compactedUpToMessageId: lastDuplicate!.compactedUpToMessageId!,
          compactedUpToMessageCount: lastDuplicate!.compactedUpToMessageCount,
        },
      );
      expect(normalized.find((row) => row.id === "duplicate-1")?.parts).toEqual(
        [{ type: "text", text: "NEW SYNTHETIC PREFIX FACT" }],
      );
      expect(restored.messages.some((row) => row.id === "duplicate-1")).toBe(
        false,
      );
      expect(restored.needsRecheck).toBe(false);

      // Actual manual request remains in-flight while normal ingress's
      // existing queued marker and claim DB primitives admit a new run.
      const lateManual = job("Old manual summary, stale boundary.");
      const manual = track(post("stale", "keep old evidence"));
      await awaitJob(lateManual, manual);
      expect(
        await setChatRunStatus("stale", "queued", {
          onlyIfActiveStreamId: null,
        }),
      ).toBe(true);
      expect(
        await claimChatActiveStreamIdWithStatus("stale", "wrun_fixture"),
      ).toMatchObject({ claimed: true, status: "queued" });
      expect(
        await claimChatActiveStreamAndMarkRunning("stale", "wrun_fixture"),
      ).toBe(true);
      await seedMessage("stale", 8);
      await seedMessage("stale", 9);
      expect((await post("stale")).status).toBe(409);
      expect(modelCalls).toBe(3);
      const newAuto = job("Newer automatic summary, fresh boundary.");
      const messages: ModelMessage[] = Array.from({ length: 10 }, (_, i) => ({
        role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
        content: `Synthetic model ${i}: ` + "fixture output ".repeat(400),
      }));
      const auto = track(
        compactAndCheckpointStep({
          messages,
          modelId: "fixture-model",
          chatId: "stale",
          sessionId: "fixture-session",
          userId: "fixture-owner",
          totalUiMessageCount: 10,
          lastUiMessageId: "stale-9",
          forceTier2: true,
        }),
      );
      await awaitJob(newAuto, auto);
      newAuto.release.release();
      expect(await auto).toMatchObject({ changed: true, didCheckpoint: true });
      expect(await getLatestCompactionCheckpoint("stale")).toMatchObject({
        compactedUpToMessageId: "stale-9",
        summaryText: newAuto.summary,
      });
      expect(await snapshot("stale")).toMatchObject({
        checkpoints: 1,
        notices: 1,
        status: "running",
        stream: "wrun_fixture",
        assistantRevision: 1,
      });
      // Older manual response arrives after newer auto checkpoint: commits
      // nevertheless, and createdAt-based latest now returns older anchor.
      lateManual.release.release();
      expect(await (await manual).json()).toMatchObject({
        compacted: true,
        summaryText: lateManual.summary,
      });
      const latest = await getLatestCompactionCheckpoint("stale");
      expect(latest?.compactedUpToMessageId).toBe("stale-5");
      expect(latest?.summaryText).toContain(lateManual.summary);
      expect(await snapshot("stale")).toMatchObject({
        checkpoints: 2,
        notices: 2,
        events: 2,
        status: "running",
        stream: "wrun_fixture",
        assistantRevision: 2,
      });
      expect(modelCalls).toBe(4);

      // Checkpoint and visible notice are independent commits. Fault on
      // notice insert after successful summary/DB checkpoint leaves a
      // durable invisible checkpoint; retry skips without repairing notice.
      await observer`create function fail_compaction_notice() returns trigger language plpgsql as 'begin if new.chat_id = ''notice-fail'' and new.id like ''compact_%'' then raise exception ''synthetic notice failure''; end if; return new; end;'`;
      await observer`create trigger fail_notice before insert on chat_messages for each row execute function fail_compaction_notice()`;
      const faultJob = job("Persisted summary despite failed notice.");
      const fault = track(post("notice-fail"));
      await awaitJob(faultJob, fault);
      faultJob.release.release();
      await expect(fault).rejects.toMatchObject({ cause: { code: "P0001" } });
      expect(await snapshot("notice-fail")).toMatchObject({
        checkpoints: 1,
        notices: 0,
        events: 1,
      });
      await observer`drop trigger fail_notice on chat_messages`;
      expect(await (await post("notice-fail")).json()).toMatchObject({
        compacted: false,
        reason: "Conversation is already compacted up to date.",
      });
      expect(await snapshot("notice-fail")).toMatchObject({
        checkpoints: 1,
        notices: 0,
        events: 1,
      });
      expect(modelCalls).toBe(5);

      // Offline SQL primitive for the proposed short publication fence.
      // Parent FOR UPDATE blocks FK-backed new message commit; per-row SHARE
      // NOWAIT protects the exact source against edits/deletes without waiting
      // on legacy message-first deletion. No summarizer under this lock.
      await observer`insert into chats(id,session_id,title,status) values ('source-fence','fixture-session','Source fence','idle')`;
      await seedMessage("source-fence", 0);
      await seedMessage("source-fence", 1);
      const writerInsert = connect();
      const writerEdit = connect();
      const [insertPid] = await writerInsert<
        { pid: number }[]
      >`select pg_backend_pid() as pid`;
      const [editPid] = await writerEdit<
        { pid: number }[]
      >`select pg_backend_pid() as pid`;
      const blocked = async (pid: number) => {
        for (let i = 0; i < 150; i++) {
          const [row] = await observer<
            { waiting: boolean }[]
          >`select wait_event_type='Lock' as waiting from pg_stat_activity where pid=${pid}`;
          if (row?.waiting) return;
          await Bun.sleep(10);
        }
        throw new Error("Expected source mutation to wait");
      };
      const source = async () => observer<{ id: string; digest: string }[]>`
        select id,encode(sha256(convert_to(jsonb_build_array(id,role,parts,metadata,created_at)::text,'UTF8')),'hex') as digest
        from chat_messages where chat_id='source-fence' order by created_at,id limit 1025`;
      const before = await source();
      const fenceHeld = gate(),
        fenceRelease = gate();
      releases.push(fenceRelease);
      const heldFence = track(
        sql.begin(async (tx) => {
          await tx`select id from chats where id='source-fence' for update`;
          const rows = await tx<{ id: string; digest: string }[]>`
          select id,encode(sha256(convert_to(jsonb_build_array(id,role,parts,metadata,created_at)::text,'UTF8')),'hex') as digest
          from chat_messages where chat_id='source-fence' order by created_at,id limit 1025 for share nowait`;
          expect(rows).toEqual(before);
          fenceHeld.release();
          await fenceRelease.wait;
        }),
      );
      await Promise.race([
        fenceHeld.wait,
        heldFence.then(() => {
          throw new Error("Fence returned before hold");
        }),
      ]);
      const laterInsert = track(
        writerInsert`insert into chat_messages(id,chat_id,role,parts) values ('source-fence-new','source-fence','user','[{"type":"text","text":"new"}]'::jsonb)`.execute(),
      );
      const earlierEdit = track(
        writerEdit`update chat_messages set parts='[{"type":"text","text":"changed"}]'::jsonb where id='source-fence-1'`.execute(),
      );
      await blocked(insertPid!.pid);
      await blocked(editPid!.pid);
      expect(await source()).toEqual(before);
      fenceRelease.release();
      await Promise.all([heldFence, laterInsert, earlierEdit]);
      const after = await source();
      expect(after).toHaveLength(3);
      expect(after.find((row) => row.id === "source-fence-1")?.digest).not.toBe(
        before.find((row) => row.id === "source-fence-1")?.digest,
      );
      // Malformed legacy message-first ordering: abort with NOWAIT while
      // it holds the record, then it can acquire the chat lock and commit.
      const deleteHeld = gate(),
        deleteRelease = gate();
      releases.push(deleteRelease);
      const deletion = track(
        writerEdit.begin(async (tx) => {
          await tx`delete from chat_messages where id='source-fence-0'`;
          deleteHeld.release();
          await deleteRelease.wait;
          await tx`update chats set updated_at=now() where id='source-fence'`;
        }),
      );
      await Promise.race([
        deleteHeld.wait,
        deletion.then(() => {
          throw new Error("Deletion did not hold");
        }),
      ]);
      await expect(
        sql.begin(async (tx) => {
          await tx`select id from chats where id='source-fence' for update`;
          await tx`select id from chat_messages where chat_id='source-fence' for share nowait`;
        }),
      ).rejects.toMatchObject({ code: "55P03" });
      deleteRelease.release();
      await deletion;
      expect(await source()).toHaveLength(2);
    } finally {
      globalThis.fetch = originalFetch;
      for (const release of releases) release.release();
      await Promise.allSettled(outstanding);
      await Promise.allSettled(
        clients.map((client) => client.end({ timeout: 2 })),
      );
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end({ timeout: 2 });
    }
  },
  90_000,
);
