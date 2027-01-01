import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { ModelMessage } from "ai";
import * as schema from "@/lib/db/schema";
const rawPort = process.env.AUTO_COMPACTION_FIXTURE_PORT;
const port = rawPort && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}
test.skipIf(!port || port > 65535)(
  "auto compaction owner publication fence",
  async () => {
    const dbname =
      "entry_autocompact_" + crypto.randomUUID().replaceAll("-", "");
    const opts = {
      host: "127.0.0.1",
      port,
      user: "fixture",
      max: 1,
      connect_timeout: 3,
      idle_timeout: 0,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    let conn: ReturnType<typeof postgres> | undefined;
    let observer: ReturnType<typeof postgres> | undefined;
    let created = false;
    const gates: ReturnType<typeof gate>[] = [];
    const outstanding: Promise<unknown>[] = [];
    try {
      await admin`create database ${admin(dbname)}`;
      created = true;
      conn = postgres({ ...opts, database: dbname });
      observer = postgres({ ...opts, database: dbname });
      const sql = observer;
      const db = drizzle(conn, { schema });
      const migrations = join(
        dirname(fileURLToPath(import.meta.url)),
        "../../lib/db/migrations",
      );
      for (const name of (await readdir(migrations))
        .filter(
          (n) => /^\d{4}_.*\.sql$/.test(n) && Number(n.slice(0, 4)) <= 105,
        )
        .sort())
        for (const statement of (
          await readFile(join(migrations, name), "utf8")
        ).split("--> statement-breakpoint"))
          if (statement.trim()) await sql.unsafe(statement);
      await sql`insert into users(id,username) values ('fixture-owner','owner'),('fixture-other','other')`;
      await sql`insert into sessions(id,user_id,title) values ('fixture-session','fixture-owner','Fixture')`;
      for (const id of [
        "stopped",
        "superseded",
        "valid",
        "unknown",
        "wrong-owner",
        "no-metadata",
        "tier1-stopped",
        "tier1-valid",
        "notice-fail",
        "revision-fail",
        "anchor-lost",
        "retained",
        "retry-same",
        "retry-distinct",
        "retry-incomplete",
        "retry-corrupt",
        "retry-manual-later",
        "retry-stopped",
        "retry-superseded",
        "retry-vacant",
        "retry-tier1",
        "retry-nonjson",
        "genuine-noop",
        "unpriced-gateway",
        "unpriced-scaledown",
        "unpriced-invalid",
        "unpriced-fetch-failure",
        "zero-priced",
        "priced-scaledown",
      ]) {
        await sql`insert into chats(id,session_id,title,status,active_stream_id) values (${id},'fixture-session','Fixture','running','wrun_fixture')`;
        await sql`insert into chat_messages(id,chat_id,role,parts) values (${id + "-anchor"},${id},'user',${sql.json([{ type: "text", text: "Synthetic task" }])})`;
      }
      await sql.unsafe(
        `create function fixture_fail_notice() returns trigger language plpgsql as $$ begin if new.chat_id='notice-fail' and new.role='assistant' then raise exception 'synthetic notice write failure'; end if; return new; end $$`,
      );
      await sql.unsafe(
        `create trigger fixture_fail_notice before insert on chat_messages for each row execute function fixture_fail_notice()`,
      );
      await sql.unsafe(
        `create function fixture_fail_revision() returns trigger language plpgsql as $$ begin if new.id='revision-fail' and new.assistant_checkpoint_revision<>old.assistant_checkpoint_revision then raise exception 'synthetic revision write failure'; end if; return new; end $$`,
      );
      await sql.unsafe(
        `create trigger fixture_fail_revision before update on chats for each row execute function fixture_fail_revision()`,
      );
      await sql`insert into compaction_checkpoints(id,chat_id,session_id,summary_text,compacted_up_to_message_count,compacted_up_to_message_id,pre_tokens,post_tokens) values ('existing-manual','retained','fixture-session','Prior verified snapshot',1,'retained-anchor',2000,1000)`;
      const messages: ModelMessage[] = Array.from({ length: 16 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: ("Synthetic context " + i + " ").repeat(1000),
      }));
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db }));
      let metadataAvailable = true;
      let fixtureStepId: string | undefined;
      let currentStepId = "step-fixture-original";
      let missingStepMetadata = false;
      let fixtureAttempt = 1;
      mock.module("workflow", () => ({
        getStepMetadata: () => {
          if (missingStepMetadata) throw new Error("No step metadata");
          return { stepId: currentStepId, attempt: fixtureAttempt };
        },
        getWorkflowMetadata: () => {
          if (!metadataAvailable) throw new Error("No step context");
          return { workflowRunId: "wrun_fixture" };
        },
      }));
      let mode: "tier2" | "tier1" | "noop" = "tier2";
      let job:
        | {
            entered: ReturnType<typeof gate>;
            release: ReturnType<typeof gate>;
          }
        | undefined;
      let summaries = 0;
      let scaleDownCalls = 0;
      let catalogCalls = 0;
      let scaleDownConfigured = false;
      let catalogMode: "priced" | "zero" | "missing" | "invalid" | "error" =
        "priced";
      let fixtureSummary = "Synthetic summary";
      let tailMutation = false;
      let nonJsonProjection = false;
      const priorAi = await import("ai");
      mock.module("ai", () => ({
        ...priorAi,
        generateText: async () => {
          summaries++;
          job!.entered.release();
          await job!.release.wait;
          return { text: fixtureSummary };
        },
      }));
      mock.module("@entry-agents/agent", () => ({
        compactMessagesWithStats: async ({
          messages,
        }: {
          messages: ModelMessage[];
        }) => {
          if (mode === "tier1") {
            job!.entered.release();
            await job!.release.wait;
          }
          const projected =
            mode === "tier1" ? messages.slice(-4) : [...messages];
          if (tailMutation)
            projected[projected.length - 1] = {
              role: "assistant",
              content: "Changed only the projection",
            };
          if (nonJsonProjection)
            projected[projected.length - 2] = {
              role: "user",
              content: [{ type: "image", image: new Uint8Array([1, 2, 3]) }],
            };
          return {
            messages: projected,
            didCompact: mode === "tier1",
            needsCheckpointSummary: mode === "tier2",
            protectedTailStart: 12,
            preTokens: 100000,
            postTokens: 1000,
            contextWindow: 200000,
          };
        },
        runWithCompactionSink: async (
          _sink: unknown,
          fn: () => Promise<unknown>,
        ) => fn(),
        selectProtectedRecentStart: () => 12,
        estimateMessagesTokens: () => 1000,
        SYSTEM_AND_TOOLS_OVERHEAD_TOKENS: 100,
        isScaleDownConfigured: () => scaleDownConfigured,
        scaleDownSummarize: async () => {
          scaleDownCalls++;
          return "Synthetic ScaleDown summary";
        },
      }));
      mock.module("@/lib/models-with-context", () => ({
        resolveGatewayModel: async () => ({}),
        fetchModelCostCatalog: async () => {
          catalogCalls++;
          if (catalogMode === "error")
            throw new Error("Synthetic catalog error");
          if (catalogMode === "missing") return [];
          return [
            {
              id: "fixture-model",
              cost:
                catalogMode === "invalid"
                  ? { input: 1, output: -1 }
                  : catalogMode === "zero"
                    ? { input: 0, output: 0 }
                    : { input: 1, output: 2 },
            },
          ];
        },
      }));
      const { compactAndCheckpointStep } = await import("./chat-compaction");
      const snapshot = async (id: string) => {
        const [r] =
          await sql`select (select count(*)::int from compaction_checkpoints where chat_id=${id}) as checkpoints,(select count(*)::int from chat_messages where chat_id=${id} and role='assistant') as notices,assistant_checkpoint_revision as revision,last_assistant_message_at is not null as activity from chats where id=${id}`;
        return r;
      };
      const run = async (
        id: string,
        mut?: () => Promise<unknown>,
        userId = "fixture-owner",
      ) => {
        currentStepId = fixtureStepId ?? "step-fixture-" + id;
        const entered = gate(),
          release = gate();
        gates.push(release);
        job = { entered, release };
        const promise = compactAndCheckpointStep({
          messages,
          modelId: "fixture-model",
          chatId: id,
          sessionId: "fixture-session",
          userId,
          totalUiMessageCount: 1,
          lastUiMessageId: id + "-anchor",
        });
        outstanding.push(promise);
        if (mut) {
          await Promise.race([
            entered.wait,
            new Promise<never>((_resolve, reject) =>
              setTimeout(() => reject(new Error("Fixture not entered")), 2000),
            ),
          ]);
          await mut();
        }
        release.release();
        return promise;
      };
      const zero = { checkpoints: 0, notices: 0, revision: 0, activity: false };
      const stopped = await run(
        "stopped",
        () => sql`update chats set status='cancelled' where id='stopped'`,
      );
      expect(await snapshot("stopped")).toEqual(zero);
      expect(stopped).toMatchObject({
        didCheckpoint: false,
        publicationUnconfirmed: true,
      });
      const superseded = await run(
        "superseded",
        () =>
          sql`update chats set active_stream_id='wrun_new' where id='superseded'`,
      );
      expect(await snapshot("superseded")).toEqual(zero);
      expect(superseded.didCheckpoint).toBe(false);
      const valid = await run("valid");
      expect(valid.didCheckpoint).toBe(true);
      expect(valid.publicationUnconfirmed).toBeUndefined();
      mode = "noop";
      const noopCatalogBefore = catalogCalls;
      const noop = await run("genuine-noop");
      expect(noop.changed).toBe(false);
      expect(catalogCalls).toBe(noopCatalogBefore);
      expect(noop.publicationUnconfirmed).toBeUndefined();
      expect(await snapshot("genuine-noop")).toEqual(zero);
      mode = "tier2";
      expect(await snapshot("valid")).toEqual({
        checkpoints: 1,
        notices: 1,
        revision: 1,
        activity: true,
      });
      const unknown = await run(
        "unknown",
        () => sql`update chats set active_stream_id=null where id='unknown'`,
      );
      expect(await snapshot("unknown")).toEqual(zero);
      expect(unknown.didCheckpoint).toBe(false);
      const wrong = await run("wrong-owner", undefined, "fixture-other");
      expect(await snapshot("wrong-owner")).toEqual(zero);
      expect(wrong.didCheckpoint).toBe(false);
      const anchorLost = await run(
        "anchor-lost",
        () => sql`delete from chat_messages where id='anchor-lost-anchor'`,
      );
      expect(await snapshot("anchor-lost")).toEqual(zero);
      expect(anchorLost.didCheckpoint).toBe(false);
      for (const id of ["notice-fail", "revision-fail"]) {
        const failed = await run(id);
        expect(await snapshot(id)).toEqual(zero);
        expect(failed.didCheckpoint).toBe(false);
        expect(failed.changed).toBe(false);
      }
      const retained = await run(
        "retained",
        () => sql`update chats set status='cancelled' where id='retained'`,
      );
      expect(await snapshot("retained")).toEqual({ ...zero, checkpoints: 1 });
      expect(retained.didCheckpoint).toBe(false);
      expect(
        Array.from(
          await sql`select id,summary_text from compaction_checkpoints where chat_id='retained'`,
        ),
      ).toEqual([
        { id: "existing-manual", summary_text: "Prior verified snapshot" },
      ]);
      metadataAvailable = false;
      const before = summaries;
      const noMeta = await run("no-metadata");
      expect(await snapshot("no-metadata")).toEqual(zero);
      expect(noMeta.didCheckpoint).toBe(false);
      expect(summaries).toBe(before);
      metadataAvailable = true;
      mode = "tier1";
      const tier1CatalogBefore = catalogCalls;
      const tier1 = await run(
        "tier1-stopped",
        () => sql`update chats set status='cancelled' where id='tier1-stopped'`,
      );
      expect(await snapshot("tier1-stopped")).toEqual(zero);
      expect(tier1.changed).toBe(false);
      const tier1Valid = await run("tier1-valid");
      expect(tier1Valid.changed).toBe(true);
      expect(await snapshot("tier1-valid")).toEqual({
        checkpoints: 0,
        notices: 1,
        revision: 1,
        activity: true,
      });
      expect(catalogCalls).toBe(tier1CatalogBefore);
      mode = "tier2";
      fixtureStepId = "step-fixture-retry";
      fixtureAttempt = 1;
      const first = await run("retry-same");
      expect(first.didCheckpoint).toBe(true);
      const receiptBefore = await snapshot("retry-same");
      const activityBefore =
        await sql`select last_assistant_message_at::text,updated_at::text from chats where id='retry-same'`;
      const eventCount = async (id: string) =>
        (
          await sql`select count(*)::int as n from compaction_events where chat_id=${id}`
        )[0]?.n;
      expect(await eventCount("retry-same")).toBe(1);
      fixtureAttempt = 2; // same durable logical step; prior ACK was lost
      const repeated = await run("retry-same");
      expect(repeated).toEqual(first);
      expect(await snapshot("retry-same")).toEqual(receiptBefore);
      expect(
        Array.from(
          await sql`select last_assistant_message_at::text,updated_at::text from chats where id='retry-same'`,
        ),
      ).toEqual(Array.from(activityBefore));
      expect(await eventCount("retry-same")).toBe(1);
      fixtureSummary = "Divergent summary";
      expect(await run("retry-same")).toMatchObject({
        changed: false,
        didCheckpoint: false,
      });
      expect(await snapshot("retry-same")).toEqual(receiptBefore);
      fixtureSummary = "Synthetic summary";
      tailMutation = true;
      expect(await run("retry-same")).toMatchObject({
        changed: false,
        didCheckpoint: false,
      });
      expect(await snapshot("retry-same")).toEqual(receiptBefore);
      tailMutation = false;
      missingStepMetadata = true;
      const summaryCount = summaries;
      expect(await run("retry-same")).toMatchObject({
        changed: false,
        didCheckpoint: false,
      });
      expect(summaries).toBe(summaryCount);
      missingStepMetadata = false;

      fixtureStepId = "step-fixture-distinct-first";
      fixtureAttempt = 1;
      expect((await run("retry-distinct")).didCheckpoint).toBe(true);
      fixtureStepId = "step-fixture-distinct-second";
      expect((await run("retry-distinct")).didCheckpoint).toBe(true);
      const two = { checkpoints: 2, notices: 2, revision: 2, activity: true };
      expect(await snapshot("retry-distinct")).toEqual(two);
      fixtureStepId = "step-fixture-distinct-first";
      fixtureAttempt = 2;
      expect(await run("retry-distinct")).toMatchObject({
        changed: false,
        didCheckpoint: false,
      });
      expect(await snapshot("retry-distinct")).toEqual(two);
      expect(await eventCount("retry-distinct")).toBe(2);

      for (const [id, mutate] of [
        [
          "retry-incomplete",
          () =>
            sql`delete from chat_messages where chat_id='retry-incomplete' and role='assistant'`,
        ],
        [
          "retry-corrupt",
          () =>
            sql`update compaction_checkpoints set summary_text='corrupted' where chat_id='retry-corrupt'`,
        ],
        [
          "retry-manual-later",
          () =>
            sql`insert into compaction_checkpoints(id,chat_id,session_id,summary_text,compacted_up_to_message_count,compacted_up_to_message_id,pre_tokens,post_tokens,created_at) values ('later-manual','retry-manual-later','fixture-session','Later valid manual snapshot',1,'retry-manual-later-anchor',2000,1000,clock_timestamp()+interval '1 second')`,
        ],
        [
          "retry-stopped",
          () =>
            sql`update chats set status='cancelled' where id='retry-stopped'`,
        ],
        [
          "retry-superseded",
          () =>
            sql`update chats set active_stream_id='wrun_new' where id='retry-superseded'`,
        ],
        [
          "retry-vacant",
          () =>
            sql`update chats set active_stream_id=null where id='retry-vacant'`,
        ],
      ] as const) {
        fixtureStepId = "step-" + id;
        fixtureAttempt = 1;
        expect((await run(id)).didCheckpoint).toBe(true);
        await mutate();
        const beforeReplay = await snapshot(id);
        fixtureAttempt = 2;
        expect(await run(id)).toMatchObject({
          changed: false,
          didCheckpoint: false,
        });
        expect(await snapshot(id)).toEqual(beforeReplay);
      }
      expect(
        Array.from(
          await sql`select id,summary_text from compaction_checkpoints where id='later-manual'`,
        ),
      ).toEqual([
        { id: "later-manual", summary_text: "Later valid manual snapshot" },
      ]);

      // Long Tier 2 history reaches the real compaction implementation,
      // with both external summarizers represented by counted synthetic calls.
      fixtureStepId = undefined;
      fixtureAttempt = 1;
      for (const [id, catalog, configured] of [
        ["unpriced-gateway", "missing", false],
        ["unpriced-scaledown", "missing", true],
        ["unpriced-invalid", "invalid", true],
        ["unpriced-fetch-failure", "error", true],
      ] as const) {
        catalogMode = catalog;
        scaleDownConfigured = configured;
        const providerBefore = [summaries, scaleDownCalls];
        const result = await run(id);
        expect([summaries, scaleDownCalls]).toEqual(providerBefore);
        expect(result.didCheckpoint).toBe(true);
        expect(result.publicationUnconfirmed).toBeUndefined();
        expect(await snapshot(id)).toEqual({
          checkpoints: 1,
          notices: 1,
          revision: 1,
          activity: true,
        });
      }
      catalogMode = "zero";
      scaleDownConfigured = false;
      const zeroBefore = summaries;
      expect((await run("zero-priced")).didCheckpoint).toBe(true);
      expect(summaries).toBe(zeroBefore + 1);
      catalogMode = "priced";
      scaleDownConfigured = true;
      const scaleDownBefore = [summaries, scaleDownCalls];
      expect((await run("priced-scaledown")).didCheckpoint).toBe(true);
      expect([summaries, scaleDownCalls]).toEqual([
        scaleDownBefore[0],
        scaleDownBefore[1] + 1,
      ]);
      scaleDownConfigured = false;

      mode = "tier1";
      fixtureStepId = "step-retry-tier1";
      fixtureAttempt = 1;
      const firstTier1 = await run("retry-tier1");
      expect(firstTier1.changed).toBe(true);
      fixtureAttempt = 2;
      expect(await run("retry-tier1")).toEqual(firstTier1);
      expect(await snapshot("retry-tier1")).toEqual({
        checkpoints: 0,
        notices: 1,
        revision: 1,
        activity: true,
      });
      nonJsonProjection = true;
      fixtureStepId = "step-retry-nonjson";
      fixtureAttempt = 1;
      expect((await run("retry-nonjson")).changed).toBe(true);
      fixtureAttempt = 2;
      expect(await run("retry-nonjson")).toMatchObject({
        changed: false,
        didCheckpoint: false,
      });
      expect(await snapshot("retry-nonjson")).toEqual({
        checkpoints: 0,
        notices: 1,
        revision: 1,
        activity: true,
      });
    } finally {
      for (const g of gates) g.release();
      await Promise.allSettled(outstanding);
      await conn?.end({ timeout: 2 });
      await observer?.end({ timeout: 2 });
      if (created) await admin`drop database ${admin(dbname)}`;
      await admin.end({ timeout: 2 });
    }
  },
  30000,
);
