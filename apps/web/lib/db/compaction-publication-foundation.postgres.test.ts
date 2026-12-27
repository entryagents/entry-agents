import { expect, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";
import type { DrizzleClient } from "./client-impl";
import {
  type CompactionScope,
  type CompactionRequest,
  reserveCompactionFoundation,
  grantCompactionFoundationDispatch,
  publishCompactionFoundation,
  abandonUnstartedCompactionFoundation,
  recordUnknownCompactionFoundation,
} from "./compaction-publication-foundation";

const rawPort = process.env.QUEUE_CONTINUITY_TEST_PORT;
const parsed = rawPort && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
const port = parsed > 0 && parsed <= 65535 ? parsed : 0;
const user = process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres";
const migrations = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const scope = (chatId: string): CompactionScope => ({
  actorId: "fixture-owner",
  tenantId: "fixture-owner",
  sessionId: "fixture-session",
  chatId,
});
const manual: CompactionRequest = { kind: "manual", modelId: "fixture-model" };
const automatic = (runId: string): CompactionRequest => ({
  kind: "automatic",
  runId,
  modelId: "fixture-model",
});
const requestTarget = (chatId: string, id: string, request = manual) => ({
  scope: scope(chatId),
  attemptId: `attempt-${id}`,
  request,
});
const admission = (chatId: string, id: string, request = manual) => ({
  ...requestTarget(chatId, id, request),
  commandId: `command-${id}`,
  newWorkAuthorized: true,
});
const evidence = new Map<
  string,
  {
    attemptEpoch: string;
    sourceDigest: string;
    prefixDigest: string;
    sourceCount: number;
    boundaryId: string;
    boundaryCount: number;
  }
>();
function remember(
  chatId: string,
  id: string,
  result: Awaited<ReturnType<typeof reserveCompactionFoundation>>,
) {
  if (
    !result.attemptEpoch ||
    !result.sourceDigest ||
    !result.prefixDigest ||
    result.sourceCount === undefined ||
    !result.boundaryId ||
    result.boundaryCount === undefined
  )
    throw new Error("Missing fixture source evidence");
  evidence.set(`${chatId}:${id}`, {
    attemptEpoch: result.attemptEpoch,
    sourceDigest: result.sourceDigest,
    prefixDigest: result.prefixDigest,
    sourceCount: result.sourceCount,
    boundaryId: result.boundaryId,
    boundaryCount: result.boundaryCount,
  });
}
const control = (chatId: string, id: string, request = manual) => {
  const attested = evidence.get(`${chatId}:${id}`);
  if (!attested) throw new Error("Missing fixture attempt epoch");
  return {
    ...requestTarget(chatId, id, request),
    attemptEpoch: attested.attemptEpoch,
  };
};
const proof = (summaryText = "Synthetic compact checkpoint") => ({
  summaryText,
  preTokens: 8000,
  postTokens: 2000,
  contextWindow: 100000,
  threshold: 0.95,
  compactedToolCalls: 2,
  compactedAnonymousToolResults: 0,
  resultAttested: true,
});
const dispatch = (chatId: string, id: string, request = manual) => ({
  ...control(chatId, id, request),
  newWorkAuthorized: true,
});
const publication = (
  chatId: string,
  id: string,
  request = manual,
  summary?: string,
) => {
  const attested = evidence.get(`${chatId}:${id}`);
  if (!attested) throw new Error("Fixture source evidence not recorded");
  return {
    ...control(chatId, id, request),
    result: {
      ...proof(summary),
      sourceDigest: attested.sourceDigest,
      prefixDigest: attested.prefixDigest,
      sourceCount: attested.sourceCount,
      boundaryId: attested.boundaryId,
      boundaryCount: attested.boundaryCount,
    },
  };
};
function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, wait };
}
function controlled(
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

test.skipIf(!port)(
  "actual localhost PG: isolated manual/auto compaction publication generation, source CAS, rollback and receipts",
  async () => {
    const database = `entry_continuity_${crypto.randomUUID().replaceAll("-", "")}`;
    const opts = {
      host: "127.0.0.1",
      port,
      user,
      max: 1,
      connect_timeout: 3,
      idle_timeout: 0,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    const clients: ReturnType<typeof postgres>[] = [];
    const releases: ReturnType<typeof gate>[] = [];
    const pending: Promise<unknown>[] = [];
    let created = false;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      const connect = () => {
        const client = postgres({ ...opts, database });
        clients.push(client);
        return client;
      };
      const a = connect(),
        b = connect(),
        observer = connect();
      const observedQueries: { query: string; params: unknown[] }[] = [];
      const A = drizzle(a, {
          schema,
          logger: {
            logQuery(query, params) {
              observedQueries.push({ query, params });
            },
          },
        }),
        B = drizzle(b, { schema });
      const [bp] = await b<{ pid: number }[]>`select pg_backend_pid() as pid`;
      const blocked = async () => {
        for (let i = 0; i < 150; i++) {
          const [r] = await observer<
            { waiting: boolean }[]
          >`select wait_event_type='Lock' as waiting from pg_stat_activity where pid=${bp!.pid}`;
          if (r?.waiting) return;
          await Bun.sleep(10);
        }
        throw new Error("Expected DB lock wait");
      };
      const hold = (db: DrizzleClient) => {
        const entered = gate(),
          release = gate();
        releases.push(release);
        return {
          entered,
          release,
          db: controlled(db, async () => {
            entered.release();
            await release.wait;
          }),
        };
      };
      const track = <T>(p: Promise<T>) => {
        pending.push(p);
        void p.catch(() => {});
        return p;
      };
      const waitHeld = (g: ReturnType<typeof gate>, p: Promise<unknown>) =>
        Promise.race([
          g.wait,
          p.then(() => {
            throw new Error("Expected held transaction");
          }),
        ]);
      const migration = async (name: string) => {
        for (const stmt of (
          await readFile(join(migrations, name), "utf8")
        ).split("--> statement-breakpoint"))
          if (stmt.trim()) await observer.unsafe(stmt);
      };
      for (const name of (await readdir(migrations))
        .filter((n) => /^\d{4}_.*\.sql$/.test(n) && Number(n.slice(0, 4)) < 107)
        .sort())
        await migration(name);
      await observer`create table chat_compaction_attempts(chat_id text primary key)`;
      await expect(
        migration("0107_compaction_publication_foundation.sql"),
      ).rejects.toMatchObject({ code: "P0001" });
      await observer`drop table chat_compaction_attempts`;
      await migration("0107_compaction_publication_foundation.sql");
      await migration("0107_compaction_publication_foundation.sql");
      await observer`insert into users(id,username) values ('fixture-owner','owner'),('fixture-other','other'),('fixture-admin','admin')`;
      await observer`update users set is_admin=true where id='fixture-admin'`;
      await observer`insert into sessions(id,user_id,title) values ('fixture-session','fixture-owner','Fixture')`;
      const seed = async (chatId: string, count = 8) => {
        await observer`insert into chats(id,session_id,title,status,model_id) values (${chatId},'fixture-session','Fixture','idle','fixture-model')`;
        for (let i = 0; i < count; i++)
          await observer`insert into chat_messages(id,chat_id,role,parts,created_at) values (${`${chatId}-${i}`},${chatId},${i % 2 === 0 ? "user" : "assistant"},${observer.json([{ type: "text", text: `SYNTHETIC_PRIVATE_SOURCE_${chatId}_${i}` }])},${new Date(Date.UTC(2026, 0, 1, 0, 0, i))})`;
      };
      const snapshot = async (chatId: string) => {
        const [row] = await observer<
          {
            generation: string;
            checkpoints: number;
            notices: number;
            events: number;
            attempts: number;
            open: number;
            stream: string | null;
            status: string;
            revision: number;
          }[]
        >`
      select coalesce(h.generation,0)::text as generation,
        (select count(*)::int from compaction_checkpoints k where k.chat_id=c.id) as checkpoints,
        (select count(*)::int from chat_messages m where m.chat_id=c.id and m.parts->'metadata'->>'isCompactionNotice'='true') as notices,
        (select count(*)::int from compaction_events e where e.chat_id=c.id) as events,
        (select count(*)::int from chat_compaction_attempts t where t.chat_id=c.id) as attempts,
        (select count(*)::int from chat_compaction_attempts t where t.chat_id=c.id and t.status in ('reserved','dispatched','unknown')) as open,
        c.active_stream_id as stream,c.status,c.assistant_checkpoint_revision as revision
      from chats c left join chat_compaction_publication_heads h on h.chat_id=c.id where c.id=${chatId}`;
        return row;
      };
      const accept = async (chatId: string, id: string, request = manual) => {
        const result = await reserveCompactionFoundation(
          A,
          admission(chatId, id, request),
        );
        expect(result).toMatchObject({
          outcome: "reserved",
          status: "reserved",
          attemptId: `attempt-${id}`,
        });
        remember(chatId, id, result);
        return result;
      };
      const start = async (chatId: string, id: string, request = manual) => {
        await accept(chatId, id, request);
        expect(
          await grantCompactionFoundationDispatch(
            A,
            dispatch(chatId, id, request),
          ),
        ).toMatchObject({ outcome: "dispatch_granted", status: "dispatched" });
      };
      const noPublish = async (chatId: string) =>
        expect(await snapshot(chatId)).toMatchObject({
          generation: "0",
          checkpoints: 0,
          notices: 0,
          events: 0,
          revision: 0,
        });

      await seed("dupe");
      expect(
        await reserveCompactionFoundation(A, {
          ...admission("dupe", "wrong"),
          scope: { ...scope("dupe"), actorId: "fixture-other" },
        }),
      ).toEqual({ outcome: "not_found" });
      expect(
        await reserveCompactionFoundation(A, {
          ...admission("dupe", "denied"),
          newWorkAuthorized: false,
        }),
      ).toEqual({ outcome: "blocked" });
      observedQueries.length = 0;
      const held = hold(A);
      const first = track(
        reserveCompactionFoundation(held.db, admission("dupe", "same")),
      );
      await waitHeld(held.entered, first);
      const retry = track(
        reserveCompactionFoundation(B, {
          ...admission("dupe", "same"),
          attemptId: "proposed-retry",
        }),
      );
      await blocked();
      expect(await snapshot("dupe")).toMatchObject({
        generation: "0",
        attempts: 0,
      });
      held.release.release();
      const accepted = await first;
      remember("dupe", "same", accepted);
      expect(accepted).toMatchObject({
        outcome: "reserved",
        attemptId: "attempt-same",
        boundaryId: "dupe-5",
        boundaryCount: 6,
        baseGeneration: "0",
      });
      expect(await retry).toMatchObject({ ...accepted, outcome: "receipt" });
      const sourceQueries = observedQueries.filter((q) =>
        q.query.includes('from "chat_messages"'),
      );
      expect(sourceQueries).toHaveLength(3);
      expect(
        sourceQueries.some((q) => q.query.includes("for share nowait")),
      ).toBe(true);
      expect(sourceQueries.some((q) => q.query.includes("sha256"))).toBe(true);
      expect(
        sourceQueries.every((q) => !/^select\s+(?:"parts"|\*)/i.test(q.query)),
      ).toBe(true);
      expect(
        observedQueries.some(
          (q) =>
            q.query.includes("SYNTHETIC_PRIVATE_SOURCE") ||
            q.params.some(
              (p) =>
                typeof p === "string" && p.includes("SYNTHETIC_PRIVATE_SOURCE"),
            ),
        ),
      ).toBe(false);

      expect(
        await reserveCompactionFoundation(
          A,
          admission("dupe", "same", {
            ...manual,
            focus: "changed instructions",
          }),
        ),
      ).toEqual({ outcome: "conflict" });
      expect(
        await reserveCompactionFoundation(
          A,
          admission("dupe", "other", { ...manual, focus: "other" }),
        ),
      ).toEqual({ outcome: "busy" });
      expect(
        await grantCompactionFoundationDispatch(A, dispatch("dupe", "same")),
      ).toMatchObject({ outcome: "dispatch_granted" });
      expect(
        await grantCompactionFoundationDispatch(B, dispatch("dupe", "same")),
      ).toMatchObject({ outcome: "reconcile_required" });
      expect(
        await recordUnknownCompactionFoundation(A, control("dupe", "same")),
      ).toMatchObject({ outcome: "unknown" });
      expect(
        await abandonUnstartedCompactionFoundation(A, control("dupe", "same")),
      ).toMatchObject({ outcome: "reconcile_required" });
      expect(
        await reserveCompactionFoundation(A, admission("dupe", "new")),
      ).toEqual({ outcome: "busy" });
      await noPublish("dupe");
      const wrongPrefix = publication("dupe", "same");
      expect(
        await publishCompactionFoundation(A, {
          ...wrongPrefix,
          result: { ...wrongPrefix.result, prefixDigest: "b".repeat(64) },
        }),
      ).toEqual({ outcome: "conflict" });
      await noPublish("dupe");
      const committed = await publishCompactionFoundation(
        A,
        publication("dupe", "same"),
      );
      expect(committed).toMatchObject({
        outcome: "published",
        publishedGeneration: "1",
        checkpointId: expect.any(String),
        noticeId: expect.any(String),
      });
      expect(
        await publishCompactionFoundation(B, publication("dupe", "same")),
      ).toMatchObject({ ...committed, outcome: "receipt" });
      expect(
        await publishCompactionFoundation(
          A,
          publication("dupe", "same", manual, "changed result"),
        ),
      ).toEqual({ outcome: "conflict" });
      expect(await snapshot("dupe")).toMatchObject({
        generation: "1",
        checkpoints: 1,
        notices: 1,
        events: 1,
        revision: 1,
        open: 0,
      });
      expect(
        await reserveCompactionFoundation(A, admission("dupe", "same-source")),
      ).toMatchObject({
        outcome: "already_compacted",
        attemptId: "attempt-same",
      });
      const [stored] = await observer<
        { row: string }[]
      >`select row_to_json(t)::text as row from chat_compaction_attempts t where chat_id='dupe'`;
      expect(stored?.row).not.toContain("SYNTHETIC_PRIVATE_SOURCE");
      expect(stored?.row).not.toContain("Synthetic compact checkpoint");
      expect(stored?.row).not.toContain("changed instructions");
      // Same anchor edited after a committed checkpoint is NOT already up to date.
      await observer`update chat_messages set parts='[{"type":"text","text":"fixture edited"}]'::jsonb where id='dupe-1'`;
      const afterEdit = await reserveCompactionFoundation(
        A,
        admission("dupe", "changed-source"),
      );
      expect(afterEdit).toMatchObject({
        outcome: "reserved",
        boundaryId: "dupe-5",
        baseGeneration: "1",
      });
      expect(afterEdit.sourceDigest).not.toBe(accepted.sourceDigest);
      remember("dupe", "changed-source", afterEdit);
      expect(
        await abandonUnstartedCompactionFoundation(
          A,
          control("dupe", "changed-source"),
        ),
      ).toMatchObject({ outcome: "cancelled" });
      expect(
        await grantCompactionFoundationDispatch(
          A,
          dispatch("dupe", "changed-source"),
        ),
      ).toMatchObject({ outcome: "receipt", status: "cancelled" });

      // Source changes after actual dispatch cannot publish any effects.
      for (const mutation of [
        "edit",
        "append",
        "delete",
        "lifecycle",
        "predecessor",
      ]) {
        await seed(mutation);
        await start(mutation, mutation);
        if (mutation === "edit")
          await observer`update chat_messages set parts='[{"type":"text","text":"edited"}]'::jsonb where id='edit-1'`;
        if (mutation === "append")
          await observer`insert into chat_messages(id,chat_id,role,parts) values ('append-new','append','user','[]'::jsonb)`;
        if (mutation === "delete")
          await observer`delete from chat_messages where id='delete-2'`;
        if (mutation === "lifecycle")
          await observer`update chats set status='completed',last_settled_stream_id='wrun_done',run_status_updated_at=now() where id='lifecycle'`;
        if (mutation === "predecessor")
          await observer`insert into compaction_checkpoints(id,chat_id,session_id,summary_text,compacted_up_to_message_count,compacted_up_to_message_id,pre_tokens,post_tokens) values ('legacy-newer','predecessor','fixture-session','legacy',6,'predecessor-5',8000,2000)`;
        expect(
          await publishCompactionFoundation(A, publication(mutation, mutation)),
        ).toMatchObject({ outcome: "stale" });
        expect(await snapshot(mutation)).toMatchObject({
          generation: "0",
          checkpoints: mutation === "predecessor" ? 1 : 0,
          notices: 0,
          events: 0,
          revision: 0,
          open: 0,
        });
        expect(
          await publishCompactionFoundation(A, publication(mutation, mutation)),
        ).toMatchObject({ outcome: "receipt", status: "stale" });
      }
      // Source changes before the dispatch reservation is consumed: no grant.
      await seed("predispatch");
      await accept("predispatch", "pd");
      await observer`delete from chat_messages where id='predispatch-1'`;
      expect(
        await grantCompactionFoundationDispatch(
          A,
          dispatch("predispatch", "pd"),
        ),
      ).toMatchObject({ outcome: "stale" });
      await noPublish("predispatch");

      // Real existing run ownership may advance while manual summary waits.
      // Automatic isolated publisher can reserve despite manual open; later
      // old manual cannot overwrite generation, no stale success event.
      await seed("auto-first");
      await start("auto-first", "manual");
      await observer`update chats set status='running',active_stream_id='wrun_auto',run_status_updated_at=now() where id='auto-first'`;
      const autoRequest = automatic("wrun_auto");
      expect(
        await reserveCompactionFoundation(
          A,
          admission("auto-first", "bad-auto", automatic("wrun_wrong")),
        ),
      ).toEqual({ outcome: "blocked" });
      await start("auto-first", "auto", autoRequest);
      expect(
        await publishCompactionFoundation(
          A,
          publication(
            "auto-first",
            "auto",
            autoRequest,
            "<!-- compact:exact -->\nnot exact",
          ),
        ),
      ).toEqual({ outcome: "invalid" });
      expect(
        await publishCompactionFoundation(
          B,
          publication("auto-first", "auto", autoRequest, "new auto summary"),
        ),
      ).toMatchObject({ outcome: "published", publishedGeneration: "1" });
      expect(
        await publishCompactionFoundation(
          A,
          publication("auto-first", "manual", manual, "late manual"),
        ),
      ).toMatchObject({ outcome: "stale" });
      expect(await snapshot("auto-first")).toMatchObject({
        generation: "1",
        checkpoints: 1,
        notices: 1,
        events: 1,
        revision: 1,
        stream: "wrun_auto",
        status: "running",
      });
      const [autoCheckpoint] = await observer<
        { summary_text: string; compacted_up_to_message_id: string }[]
      >`select summary_text,compacted_up_to_message_id from compaction_checkpoints where chat_id='auto-first'`;
      expect(autoCheckpoint).toEqual({
        summary_text: "new auto summary",
        compacted_up_to_message_id: "auto-first-7",
      });

      // Opposite ordering: manual wins while idle, then auto observes its
      // predecessor and commits generation 2; replay of manual stays read-only.
      await seed("manual-first");
      await start("manual-first", "m1");
      const manualResult = await publishCompactionFoundation(
        A,
        publication("manual-first", "m1"),
      );
      expect(manualResult).toMatchObject({
        outcome: "published",
        publishedGeneration: "1",
      });
      await observer`update chats set status='running',active_stream_id='wrun_next',run_status_updated_at=now() where id='manual-first'`;
      const nextAuto = automatic("wrun_next");
      await start("manual-first", "a2", nextAuto);
      expect(
        await publishCompactionFoundation(
          B,
          publication("manual-first", "a2", nextAuto, "newer auto"),
        ),
      ).toMatchObject({ outcome: "published", publishedGeneration: "2" });
      expect(
        await publishCompactionFoundation(A, publication("manual-first", "m1")),
      ).toMatchObject({ ...manualResult, outcome: "receipt" });
      expect(await snapshot("manual-first")).toMatchObject({
        generation: "2",
        checkpoints: 2,
        notices: 2,
        events: 2,
        revision: 2,
        stream: "wrun_next",
      });
      await start("manual-first", "stale-run", nextAuto);
      await observer`update chats set active_stream_id='wrun_newer_owner' where id='manual-first'`;
      expect(
        await publishCompactionFoundation(
          A,
          publication("manual-first", "stale-run", nextAuto),
        ),
      ).toMatchObject({ outcome: "stale" });
      expect(await snapshot("manual-first")).toMatchObject({
        generation: "2",
        checkpoints: 2,
        notices: 2,
        events: 2,
        stream: "wrun_newer_owner",
      });

      // Atomic checkpoint/notice/receipt/telemetry: failure after checkpoint and
      // generation CAS rolls back everything. Retry publishes same known result.
      await seed("rollback");
      await start("rollback", "rb");
      await observer`create function suppress_foundation_notice() returns trigger language plpgsql as 'begin if new.chat_id = ''rollback'' and new.id like ''compact_fnd_%'' then return null; end if; return new; end;'`;
      await observer`create trigger suppress_notice before insert on chat_messages for each row execute function suppress_foundation_notice()`;
      await expect(
        publishCompactionFoundation(A, publication("rollback", "rb")),
      ).rejects.toThrow("notice insert not applied");
      await noPublish("rollback");
      expect(await snapshot("rollback")).toMatchObject({
        attempts: 1,
        open: 1,
      });
      await observer`drop trigger suppress_notice on chat_messages`;
      await observer`create function suppress_foundation_event() returns trigger language plpgsql as 'begin if new.chat_id = ''rollback'' then return null; end if; return new; end;'`;
      await observer`create trigger suppress_event before insert on compaction_events for each row execute function suppress_foundation_event()`;
      await expect(
        publishCompactionFoundation(A, publication("rollback", "rb")),
      ).rejects.toThrow("event insert not applied");
      await noPublish("rollback");
      await observer`drop trigger suppress_event on compaction_events`;
      const rollback = controlled(A, async () => {
        throw new Error("synthetic post receipt rollback");
      });
      await expect(
        publishCompactionFoundation(rollback, publication("rollback", "rb")),
      ).rejects.toThrow("post receipt rollback");
      await noPublish("rollback");
      const rb = await publishCompactionFoundation(
        A,
        publication("rollback", "rb"),
      );
      expect(rb).toMatchObject({
        outcome: "published",
        publishedGeneration: "1",
      });
      expect(
        await publishCompactionFoundation(B, publication("rollback", "rb")),
      ).toMatchObject({ ...rb, outcome: "receipt" });
      expect(await snapshot("rollback")).toMatchObject({
        generation: "1",
        checkpoints: 1,
        notices: 1,
        events: 1,
        revision: 1,
        open: 0,
      });

      // Explicitly cancel unstarted abandoned claim, not dispatch uncertainty.
      await seed("abandon");
      await accept("abandon", "abandoned");
      expect(
        await abandonUnstartedCompactionFoundation(
          A,
          control("abandon", "abandoned"),
        ),
      ).toMatchObject({ outcome: "cancelled" });
      await accept("abandon", "replacement");
      expect(
        await grantCompactionFoundationDispatch(
          A,
          dispatch("abandon", "replacement"),
        ),
      ).toMatchObject({ outcome: "dispatch_granted" });
      expect(
        await recordUnknownCompactionFoundation(
          A,
          control("abandon", "replacement"),
        ),
      ).toMatchObject({ outcome: "unknown" });
      expect(
        await abandonUnstartedCompactionFoundation(
          A,
          control("abandon", "replacement"),
        ),
      ).toMatchObject({ outcome: "reconcile_required" });
      expect(
        await reserveCompactionFoundation(A, admission("abandon", "third")),
      ).toEqual({ outcome: "busy" });
      await noPublish("abandon");

      // Exact authorized admin scope is separate from owner; revocation can't
      // mutate a prior attempt or silently enroll a different actor.
      await seed("admin");
      const actor = { ...scope("admin"), actorId: "fixture-admin" };
      const adminAdmission = { ...admission("admin", "admin"), scope: actor };
      const adminReserved = await reserveCompactionFoundation(
        A,
        adminAdmission,
      );
      expect(adminReserved).toMatchObject({ outcome: "reserved" });
      remember("admin", "admin", adminReserved);
      expect(
        await grantCompactionFoundationDispatch(A, dispatch("admin", "admin")),
      ).toEqual({ outcome: "not_found" });
      await observer`update users set is_admin=false where id='fixture-admin'`;
      expect(
        await grantCompactionFoundationDispatch(A, {
          ...dispatch("admin", "admin"),
          scope: actor,
        }),
      ).toEqual({ outcome: "not_found" });
      await observer`update users set is_admin=true where id='fixture-admin'`;
      expect(
        await abandonUnstartedCompactionFoundation(A, {
          ...control("admin", "admin"),
          scope: actor,
        }),
      ).toMatchObject({ outcome: "cancelled" });

      // DB-generated attempt epoch fences an old callback even if a chat
      // is deleted and recreated with identical command and source IDs.
      await seed("epoch");
      await start("epoch", "epoch");
      const oldResult = publication("epoch", "epoch");
      const oldEpoch = oldResult.attemptEpoch;
      await observer`delete from chats where id='epoch'`;
      await seed("epoch");
      await start("epoch", "epoch");
      expect(publication("epoch", "epoch").attemptEpoch).not.toBe(oldEpoch);
      expect(await publishCompactionFoundation(A, oldResult)).toEqual({
        outcome: "not_found",
      });
      expect(await abandonUnstartedCompactionFoundation(A, oldResult)).toEqual({
        outcome: "not_found",
      });
      await noPublish("epoch");
      expect(
        await publishCompactionFoundation(A, publication("epoch", "epoch")),
      ).toMatchObject({ outcome: "published", publishedGeneration: "1" });
      // Overlarge or malformed sources never reserve partial coverage.
      await seed("too-many", 2);
      await observer`insert into chat_messages(id,chat_id,role,parts) select 'too-many-extra-'||n,'too-many','assistant','[]'::jsonb from generate_series(1,1023) n`;
      expect(
        await reserveCompactionFoundation(A, admission("too-many", "bounded")),
      ).toEqual({ outcome: "too_large" });
      await seed("too-large-bytes", 2);
      await observer`update chat_messages set parts=jsonb_build_array(jsonb_build_object('type','text','text',repeat('x',16777217))) where id='too-large-bytes-0'`;
      expect(
        await reserveCompactionFoundation(
          A,
          admission("too-large-bytes", "bytes"),
        ),
      ).toEqual({ outcome: "too_large" });
      expect(await snapshot("too-large-bytes")).toMatchObject({
        generation: "0",
        attempts: 0,
      });
      await seed("malformed");
      await observer`update chat_messages set parts='{"id":"wrong","role":"assistant","parts":[]}'::jsonb where id='malformed-1'`;
      expect(
        await reserveCompactionFoundation(
          A,
          admission("malformed", "malformed"),
        ),
      ).toEqual({ outcome: "conflict" });
      expect(await snapshot("too-many")).toMatchObject({
        generation: "0",
        attempts: 0,
      });
      expect(await snapshot("malformed")).toMatchObject({
        generation: "0",
        attempts: 0,
      });
      // Exact migration replay after data preserves state, not reinitialization.
      const beforeReplay = await snapshot("dupe");
      await migration("0107_compaction_publication_foundation.sql");
      expect(await snapshot("dupe")).toEqual(beforeReplay);
    } finally {
      for (const release of releases) release.release();
      await Promise.allSettled(pending);
      await Promise.allSettled(clients.map((c) => c.end({ timeout: 2 })));
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end({ timeout: 2 });
    }
  },
  90_000,
);
