import { expect, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { Scope } from "@/lib/chat/continuity-eval/ingress-attempt-contract";
import { deriveIngressReleaseWitness } from "@/lib/chat/continuity-eval/ingress-release-binding";
import { admitQueuedPrompt } from "./queue-continuity";
import {
  applyIngressFoundation,
  enrollIngressFoundation,
} from "./ingress-attempt-foundation";
import * as schema from "./schema";
import type { DrizzleClient } from "./client-impl";

// Dedicated localhost fixture only. Never read POSTGRES_URL.
const fixturePort = process.env.QUEUE_CONTINUITY_TEST_PORT;
const parsedPort =
  fixturePort && /^\d{1,5}$/.test(fixturePort) ? Number(fixturePort) : 0;
const testPort = parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 0;
const fixtureUser = process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres";
const migrationDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "migrations",
);

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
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
const paidProof = {
  allowed: true,
  plan: "builder_monthly",
  isAdmin: false,
} as const;
const identity = (chatId: string) => ({
  tenantId: "fixture-owner",
  sessionId: "fixture-session",
  chatId,
});
const admission = (
  scope: Scope,
  expectedRevision: number,
  id: string,
  userMessageId = `msg-${id}`,
) => ({
  scope,
  expectedRevision,
  type: "admit" as const,
  commandId: `command-${id}`,
  attemptId: `attempt-${id}`,
  userMessageId,
  payloadHash: "a".repeat(64),
  mode: "new" as const,
});
const target = (scope: Scope, expectedRevision: number, id: string) => ({
  scope,
  expectedRevision,
  attemptId: `attempt-${id}`,
});
const reservation = (scope: Scope, expectedRevision: number, id: string) => ({
  ...target(scope, expectedRevision, id),
  reservationId: `reservation-${id}`,
});
const owner = (scope: Scope, expectedRevision: number, id: string) => ({
  ...reservation(scope, expectedRevision, id),
  runId: `wrun_${id}`,
  ownerAttested: true,
});

test.skipIf(!testPort)(
  "actual PostgreSQL: scoped ingress attempts, CAS, cancellation, queue and owner races (unwired)",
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
    const pending: Promise<unknown>[] = [];
    const gates: ReturnType<typeof gate>[] = [];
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
      const observedQueries: { query: string; params: unknown[] }[] = [];
      const A = drizzle(a, {
          schema,
          logger: {
            logQuery(query, params) {
              observedQueries.push({ query, params });
            },
          },
        }),
        B = drizzle(b, { schema }),
        C = drizzle(c, { schema });
      const pids = await Promise.all(
        [a, b, c].map(
          (client) => client<{ pid: number }[]>`select pg_backend_pid() as pid`,
        ),
      );
      const blocked = async (index: number) => {
        for (let i = 0; i < 150; i++) {
          const [row] = await observer<
            { waiting: boolean }[]
          >`select wait_event_type='Lock' as waiting from pg_stat_activity where pid=${pids[index]![0]!.pid}`;
          if (row?.waiting) return;
          await Bun.sleep(10);
        }
        throw new Error("Expected fixture backend to wait for DB lock");
      };
      const held = (db: DrizzleClient) => {
        const entered = gate(),
          release = gate();
        gates.push(release);
        return {
          db: controlled(db, async () => {
            entered.release();
            await release.wait;
          }),
          entered,
          release,
        };
      };
      const track = <T>(promise: Promise<T>) => {
        pending.push(promise);
        void promise.catch(() => {});
        return promise;
      };
      const waitHeld = async (
        entered: ReturnType<typeof gate>,
        operation: Promise<unknown>,
      ) => {
        await Promise.race([
          entered.wait,
          operation.then(() => {
            throw new Error("Expected transaction to remain held");
          }),
        ]);
      };
      const migration = async (name: string) => {
        for (const statement of (
          await readFile(join(migrationDir, name), "utf8")
        ).split("--> statement-breakpoint"))
          if (statement.trim()) await observer.unsafe(statement);
      };
      for (const name of (await readdir(migrationDir))
        .filter((n) => /^\d{4}_.*\.sql$/.test(n) && Number(n.slice(0, 4)) < 106)
        .sort())
        await migration(name);
      await observer`insert into users (id,username,plan) values ('fixture-owner','owner','builder_monthly'),('fixture-other','other','free')`;
      await observer`insert into sessions (id,user_id,title) values ('fixture-session','fixture-owner','Fixture'),('foreign-session','fixture-other','Other')`;
      await observer`insert into chats (id,session_id,title,status) values
        ('race','fixture-session','Race','idle'),('stop-first','fixture-session','Stop first','idle'),('rollback-start','fixture-session','Rollback start','idle'),('running-fixture','fixture-session','Running','idle'),('rollback','fixture-session','Rollback','idle'),('downgrade','fixture-session','Downgrade','idle'),('queue-first','fixture-session','Queue first','idle'),('direct-first','fixture-session','Direct first','idle'),('prepared-first','fixture-session','Prepared first','idle'),('delete-race','fixture-session','Delete race','idle'),('legacy','fixture-session','Legacy','queued'),('foreign','foreign-session','Foreign','idle')`;
      const [absent] = await observer<
        { heads: string | null }[]
      >`select to_regclass('chat_ingress_attempt_heads')::text as heads`;
      expect(absent?.heads).toBeNull();
      // Legacy reconciler can crash after DDL commits but before recording
      // migration acknowledgement. A present partial/wrong schema is never
      // accepted as "already applied" (P0001, not duplicate-object SQLSTATE).
      await observer`create table chat_ingress_attempt_heads(chat_id text primary key)`;
      await expect(
        migration("0106_ingress_attempt_foundation.sql"),
      ).rejects.toMatchObject({ code: "P0001" });
      const [partial] = await observer<
        { attempts: string | null }[]
      >`select to_regclass('chat_ingress_attempts')::text as attempts`;
      expect(partial?.attempts).toBeNull();
      await observer`create table chat_ingress_attempts(chat_id text primary key)`;
      await expect(
        migration("0106_ingress_attempt_foundation.sql"),
      ).rejects.toMatchObject({ code: "P0001" });
      await observer`drop table chat_ingress_attempts,chat_ingress_attempt_heads`;
      await migration("0106_ingress_attempt_foundation.sql");
      // Exact already-completed DDL replays successfully.
      await migration("0106_ingress_attempt_foundation.sql");
      // Validate actual shape, not mere relation names.
      await observer`alter table chat_ingress_attempts alter column payload_hash drop not null`;
      await expect(
        migration("0106_ingress_attempt_foundation.sql"),
      ).rejects.toMatchObject({ code: "P0001" });
      await observer`alter table chat_ingress_attempts alter column payload_hash set not null`;
      await observer`alter table chat_ingress_attempt_heads alter column revision set default 1`;
      await expect(
        migration("0106_ingress_attempt_foundation.sql"),
      ).rejects.toMatchObject({ code: "P0001" });
      await observer`alter table chat_ingress_attempt_heads alter column revision set default 0`;
      await observer`drop index chat_ingress_one_open_idx`;
      await observer`create index chat_ingress_one_open_idx on chat_ingress_attempts(chat_id) where status <> 'cancelled'`;
      await expect(
        migration("0106_ingress_attempt_foundation.sql"),
      ).rejects.toMatchObject({ code: "P0001" });
      await observer`drop index chat_ingress_one_open_idx`;
      await observer`create unique index chat_ingress_one_open_idx on chat_ingress_attempts(chat_id) where status not in ('cancelled','completed','failed')`;
      await migration("0106_ingress_attempt_foundation.sql");
      const [shapeCheck] = await observer<
        { definition: string }[]
      >`select pg_get_constraintdef(oid) as definition from pg_constraint where conname='chat_ingress_state_shape' and conrelid='chat_ingress_attempts'::regclass`;
      if (!shapeCheck) throw new Error("Fixture shape constraint missing");
      await observer`alter table chat_ingress_attempts drop constraint chat_ingress_state_shape`;
      await observer`alter table chat_ingress_attempts add constraint chat_ingress_state_shape check (true)`;
      await expect(
        migration("0106_ingress_attempt_foundation.sql"),
      ).rejects.toMatchObject({ code: "P0001" });
      await observer`alter table chat_ingress_attempts drop constraint chat_ingress_state_shape`;
      await observer.unsafe(
        `alter table chat_ingress_attempts add constraint chat_ingress_state_shape ${shapeCheck.definition}`,
      );
      const exactDdl = await readFile(
        join(migrationDir, "0106_ingress_attempt_foundation.sql"),
        "utf8",
      );
      // Independent sessions can both reconcile a completed DDL rather
      // than one claiming duplicate-object success after racing.
      await Promise.all([a.unsafe(exactDdl), b.unsafe(exactDdl)]);
      const enroll = async (chatId: string, db = A) => {
        const result = await enrollIngressFoundation(db, identity(chatId));
        expect(result.kind).toBe("ready");
        if (result.kind !== "ready") throw new Error("Enrollment missing");
        return result.scope;
      };
      const snapshot = async (chatId: string) => {
        const [row] = await observer<
          {
            revision: string;
            openAttempts: number;
            attempts: number;
            status: string;
            stream: string | null;
            queue: number;
            messages: number;
            events: number;
          }[]
        >`select coalesce(h.revision,0)::text as revision,
          (select count(*)::int from chat_ingress_attempts i where i.chat_id=c.id and i.status not in ('cancelled','completed','failed')) as "openAttempts",
          (select count(*)::int from chat_ingress_attempts i where i.chat_id=c.id) as attempts,c.status,c.active_stream_id as stream,
          jsonb_array_length(coalesce(c.queued_prompts,'[]'::jsonb)) as queue,
          (select count(*)::int from chat_messages m where m.chat_id=c.id) as messages,
          (select count(*)::int from chat_continuity_events e where e.chat_id=c.id) as events
          from chats c left join chat_ingress_attempt_heads h on h.chat_id=c.id where c.id=${chatId}`;
        return row;
      };
      const insertUser = async (chatId: string, id: string) => {
        await observer`insert into chat_messages (id,chat_id,role,parts) values (${id},${chatId},'user',${observer.json([{ type: "text", text: "Synthetic fixture only" }])})`;
      };
      const queue = (
        db: Pick<DrizzleClient, "transaction">,
        chatId: string,
        id: string,
        ingressFence?: true,
      ) =>
        admitQueuedPrompt(db, {
          chatId,
          sessionId: "fixture-session",
          userId: "fixture-owner",
          clientSuppliedId: true,
          shadowEnabled: true,
          ...(ingressFence ? { ingressFence } : {}),
          prompt: {
            id,
            text: "Synthetic queued",
            payload: { text: "Synthetic queued" },
            createdAt: "2026-01-01T00:00:00Z",
            modelId: null,
            reasoningEffort: null,
          },
        });
      // Concurrent enrollment atomically returns a shared DB-generated epoch.
      const e = held(A);
      const e1 = track(enrollIngressFoundation(e.db, identity("race")));
      await waitHeld(e.entered, e1);
      const e2 = track(enrollIngressFoundation(B, identity("race")));
      await blocked(1);
      expect(await snapshot("race")).toMatchObject({
        revision: "0",
        attempts: 0,
      });
      e.release.release();
      const first = await e1,
        second = await e2;
      expect(first).toEqual(second);
      if (first.kind !== "ready") throw new Error("Expected enrollment");
      const scope = first.scope;
      expect(scope.ownershipEpoch).toMatch(/^[0-9a-f-]{36}$/);
      expect(await enrollIngressFoundation(A, identity("legacy"))).toEqual({
        kind: "blocked",
      });
      expect(await enrollIngressFoundation(A, identity("foreign"))).toEqual({
        kind: "not_found",
      });

      // Competing same command + different proposed ID recovers first receipt;
      // conflicting payload and different command cannot create second open.
      const h = held(A);
      const accepted = track(
        applyIngressFoundation(h.db, admission(scope, 0, "race"), paidProof),
      );
      await waitHeld(h.entered, accepted);
      const retry = track(
        applyIngressFoundation(
          B,
          { ...admission(scope, 0, "race"), attemptId: "proposed-retry" },
          paidProof,
        ),
      );
      const competitor = track(
        applyIngressFoundation(C, admission(scope, 0, "different"), paidProof),
      );
      await blocked(1);
      await blocked(2);
      expect(await snapshot("race")).toEqual({
        revision: "0",
        openAttempts: 0,
        attempts: 0,
        status: "idle",
        stream: null,
        queue: 0,
        messages: 0,
        events: 0,
      });
      h.release.release();
      expect(await accepted).toEqual({
        outcome: "accepted",
        revision: 1,
        attemptId: "attempt-race",
      });
      expect(await retry).toEqual({
        outcome: "receipt",
        revision: 1,
        attemptId: "attempt-race",
      });
      expect(await competitor).toEqual({ outcome: "stale", revision: 1 });
      expect(
        await applyIngressFoundation(
          A,
          { ...admission(scope, 1, "race"), payloadHash: "b".repeat(64) },
          paidProof,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 1 });
      expect(
        await applyIngressFoundation(
          A,
          admission(scope, 1, "different"),
          paidProof,
        ),
      ).toMatchObject({ outcome: "blocked", revision: 1 });
      expect(
        await applyIngressFoundation(
          A,
          {
            ...target(
              { ...scope, ownershipEpoch: crypto.randomUUID() },
              1,
              "race",
            ),
            type: "stop",
          },
          paidProof,
        ),
      ).toEqual({ outcome: "not_found" });
      expect(
        await applyIngressFoundation(
          A,
          {
            ...target({ ...scope, tenantId: "fixture-other" }, 1, "race"),
            type: "stop",
          },
          paidProof,
        ),
      ).toEqual({ outcome: "not_found" });
      expect(await snapshot("race")).toMatchObject({
        revision: "1",
        openAttempts: 1,
        attempts: 1,
        events: 0,
      });

      // Preparation requires an actual scoped existing user row; no insert or
      // first-materialization event. Stop races same revision as preparation.
      expect(
        await applyIngressFoundation(
          A,
          { ...target(scope, 1, "race"), type: "prepare" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 1 });
      await insertUser("race", "msg-race");
      const preparing = held(A);
      const prep = track(
        applyIngressFoundation(
          preparing.db,
          { ...target(scope, 1, "race"), type: "prepare" },
          paidProof,
        ),
      );
      await waitHeld(preparing.entered, prep);
      const competingStop = track(
        applyIngressFoundation(
          B,
          { ...target(scope, 1, "race"), type: "stop" },
          paidProof,
        ),
      );
      await blocked(1);
      expect(await snapshot("race")).toMatchObject({
        revision: "1",
        messages: 1,
        openAttempts: 1,
      });
      preparing.release.release();
      expect(await prep).toMatchObject({ outcome: "prepared", revision: 2 });
      expect(await competingStop).toMatchObject({
        outcome: "stale",
        revision: 2,
      });
      expect(
        await applyIngressFoundation(
          B,
          { ...target(scope, 2, "race"), type: "stop" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "cancelled", revision: 3 });
      expect(
        await applyIngressFoundation(
          A,
          { ...reservation(scope, 3, "race"), type: "reserve_dispatch" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "receipt", revision: 3 });
      expect(await snapshot("race")).toMatchObject({
        revision: "3",
        messages: 1,
        openAttempts: 0,
        events: 0,
        status: "idle",
      });
      // New attempt only via explicit regeneration; old Stop/terminal cannot cross.
      const regen = {
        ...admission(scope, 3, "regen", "msg-race"),
        mode: "regenerate" as const,
      };
      expect(await applyIngressFoundation(A, regen, paidProof)).toMatchObject({
        outcome: "accepted",
        revision: 4,
      });
      expect(
        await applyIngressFoundation(
          A,
          { ...target(scope, 4, "race"), type: "stop" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "receipt", revision: 4 });
      expect(
        await applyIngressFoundation(
          A,
          {
            ...owner(scope, 4, "race"),
            type: "terminal",
            status: "completed",
            terminalAttested: true,
          },
          paidProof,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 4 });
      expect(await snapshot("race")).toMatchObject({
        revision: "4",
        attempts: 2,
        openAttempts: 1,
      });
      const beforeReplay = await snapshot("race");
      await migration("0106_ingress_attempt_foundation.sql");
      expect(await snapshot("race")).toEqual(beforeReplay);
      expect(await enrollIngressFoundation(A, identity("race"))).toEqual({
        kind: "ready",
        scope,
        revision: 4,
      });

      // Stop wins first, even though the user row was already saved.
      const ss = await enroll("stop-first");
      await insertUser("stop-first", "msg-sf");
      expect(
        await applyIngressFoundation(A, admission(ss, 0, "sf"), paidProof),
      ).toMatchObject({ outcome: "accepted", revision: 1 });
      const stopping = held(A);
      const stopFirst = track(
        applyIngressFoundation(
          stopping.db,
          { ...target(ss, 1, "sf"), type: "stop" },
          paidProof,
        ),
      );
      await waitHeld(stopping.entered, stopFirst);
      const latePrepare = track(
        applyIngressFoundation(
          B,
          { ...target(ss, 1, "sf"), type: "prepare" },
          paidProof,
        ),
      );
      await blocked(1);
      expect(await snapshot("stop-first")).toMatchObject({
        revision: "1",
        openAttempts: 1,
        messages: 1,
      });
      stopping.release.release();
      expect(await stopFirst).toMatchObject({
        outcome: "cancelled",
        revision: 2,
      });
      // Read-only terminal receipt is safe even with the previous revision.
      expect(await latePrepare).toMatchObject({
        outcome: "receipt",
        revision: 2,
      });
      expect(await snapshot("stop-first")).toMatchObject({
        revision: "2",
        openAttempts: 0,
        messages: 1,
        events: 0,
        status: "idle",
      });

      // Actual acceptance rollback while a second writer waits: the waiting
      // writer reuses revision 1 and the failed command never appears.
      const rs = await enroll("rollback-start");
      const firstHeld = gate(),
        firstRelease = gate();
      gates.push(firstRelease);
      const firstFailed = track(
        applyIngressFoundation(
          controlled(A, async () => {
            firstHeld.release();
            await firstRelease.wait;
            throw new Error("synthetic admission rollback");
          }),
          admission(rs, 0, "failed-first"),
          paidProof,
        ),
      );
      await waitHeld(firstHeld, firstFailed);
      const secondAccepted = track(
        applyIngressFoundation(B, admission(rs, 0, "survivor"), paidProof),
      );
      await blocked(1);
      expect(await snapshot("rollback-start")).toMatchObject({
        revision: "0",
        attempts: 0,
      });
      firstRelease.release();
      await expect(firstFailed).rejects.toThrow("synthetic admission rollback");
      expect(await secondAccepted).toMatchObject({
        outcome: "accepted",
        revision: 1,
        attemptId: "attempt-survivor",
      });
      expect(await snapshot("rollback-start")).toMatchObject({
        revision: "1",
        attempts: 1,
      });
      const [survivor] = await observer<
        { attempt_id: string }[]
      >`select attempt_id from chat_ingress_attempts where chat_id='rollback-start'`;
      expect(survivor).toEqual({ attempt_id: "attempt-survivor" });
      // Rollback after actual attempt update and head CAS preserves both.
      const rollbackScope = await enroll("rollback");
      await insertUser("rollback", "msg-roll");
      expect(
        await applyIngressFoundation(
          A,
          admission(rollbackScope, 0, "roll"),
          paidProof,
        ),
      ).toMatchObject({ outcome: "accepted", revision: 1 });
      const rolled = controlled(A, async () => {
        throw new Error("synthetic post-CAS rollback");
      });
      await expect(
        applyIngressFoundation(
          rolled,
          { ...target(rollbackScope, 1, "roll"), type: "prepare" },
          paidProof,
        ),
      ).rejects.toThrow("post-CAS rollback");
      expect(await snapshot("rollback")).toMatchObject({
        revision: "1",
        openAttempts: 1,
        messages: 1,
      });
      expect(
        await applyIngressFoundation(
          A,
          { ...target(rollbackScope, 1, "roll"), type: "prepare" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "prepared", revision: 2 });
      await expect(
        applyIngressFoundation(
          rolled,
          { ...target(rollbackScope, 2, "roll"), type: "stop" },
          paidProof,
        ),
      ).rejects.toThrow("post-CAS rollback");
      expect(await snapshot("rollback")).toMatchObject({
        revision: "2",
        openAttempts: 1,
        messages: 1,
      });
      expect(
        await applyIngressFoundation(
          A,
          { ...target(rollbackScope, 2, "roll"), type: "stop" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "cancelled", revision: 3 });

      // Plan changes lock owner row and invalidate stale eligibility proof.
      // Settlement and Stop retain scoped access after downgrade.
      const ds = await enroll("downgrade");
      await insertUser("downgrade", "msg-down");
      expect(
        await applyIngressFoundation(A, admission(ds, 0, "down"), paidProof),
      ).toMatchObject({ outcome: "accepted", revision: 1 });
      expect(
        await applyIngressFoundation(
          A,
          { ...target(ds, 1, "down"), type: "prepare" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "prepared", revision: 2 });
      const reserving = held(A);
      const reserve = track(
        applyIngressFoundation(
          reserving.db,
          { ...reservation(ds, 2, "down"), type: "reserve_dispatch" },
          paidProof,
        ),
      );
      await waitHeld(reserving.entered, reserve);
      const downgrade = track(
        b`update users set plan='free' where id='fixture-owner'`.execute(),
      );
      await blocked(1);
      expect(await snapshot("downgrade")).toMatchObject({ revision: "2" });
      reserving.release.release();
      expect(await reserve).toMatchObject({
        outcome: "dispatch_reserved",
        revision: 3,
      });
      await downgrade;
      expect(
        await applyIngressFoundation(
          A,
          {
            ...owner(ds, 3, "down"),
            type: "claim_gate",
            gateId: "gate-down",
            executorAttested: true,
          },
          paidProof,
        ),
      ).toMatchObject({ outcome: "blocked", revision: 3 });
      expect(
        await applyIngressFoundation(
          A,
          { ...target(ds, 3, "down"), type: "stop" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "cancel_requested", revision: 4 });
      expect(
        await applyIngressFoundation(
          A,
          { ...owner(ds, 4, "down"), type: "observe_run" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "cancel_requested", revision: 5 });
      expect(
        await applyIngressFoundation(
          A,
          {
            ...owner(ds, 5, "down"),
            type: "terminal",
            status: "completed",
            terminalAttested: true,
          },
          paidProof,
        ),
      ).toMatchObject({ outcome: "terminal", revision: 6 });
      expect(
        await applyIngressFoundation(
          A,
          {
            ...owner(ds, 6, "down"),
            type: "terminal",
            status: "cancelled",
            terminalAttested: true,
          },
          paidProof,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 6 });
      expect(await snapshot("downgrade")).toMatchObject({
        revision: "6",
        openAttempts: 0,
        status: "idle",
        events: 0,
      });
      await observer`update users set plan='builder_monthly' where id='fixture-owner'`;

      // Actual eligible first-worker gate can self-register before a start
      // observation; duplicate startup is read-only, then downgrade Stop
      // and exact terminal still settle. No workflow/provider is invoked.
      const runScope = await enroll("running-fixture");
      await insertUser("running-fixture", "msg-live");
      expect(
        await applyIngressFoundation(
          A,
          admission(runScope, 0, "live"),
          paidProof,
        ),
      ).toMatchObject({ outcome: "accepted", revision: 1 });
      expect(
        await applyIngressFoundation(
          A,
          { ...target(runScope, 1, "live"), type: "prepare" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "prepared", revision: 2 });
      expect(
        await applyIngressFoundation(
          A,
          { ...reservation(runScope, 2, "live"), type: "reserve_dispatch" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "dispatch_reserved", revision: 3 });
      const firstGate = held(A);
      const gateCommand = {
        ...owner(runScope, 3, "live"),
        type: "claim_gate" as const,
        gateId: "gate-live",
        executorAttested: true,
      };
      const claim = track(
        applyIngressFoundation(firstGate.db, gateCommand, paidProof),
      );
      await waitHeld(firstGate.entered, claim);
      const lateStart = track(
        applyIngressFoundation(
          B,
          { ...owner(runScope, 3, "live"), type: "observe_run" },
          paidProof,
        ),
      );
      await blocked(1);
      firstGate.release.release();
      expect(await claim).toMatchObject({
        outcome: "gate_claimed",
        revision: 4,
      });
      expect(await lateStart).toMatchObject({ outcome: "stale", revision: 4 });
      expect(
        await applyIngressFoundation(
          A,
          { ...owner(runScope, 4, "live"), type: "observe_run" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "receipt", revision: 4 });
      expect(
        await applyIngressFoundation(
          A,
          { ...gateCommand, expectedRevision: 4 },
          paidProof,
        ),
      ).toMatchObject({ outcome: "gate_replayed", revision: 4 });
      expect(
        await applyIngressFoundation(
          A,
          { ...gateCommand, expectedRevision: 4, gateId: "other-gate" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 4 });
      await observer`update users set plan='free' where id='fixture-owner'`;
      expect(
        await applyIngressFoundation(
          A,
          { ...gateCommand, expectedRevision: 4 },
          paidProof,
        ),
      ).toMatchObject({ outcome: "blocked", revision: 4 });
      expect(
        await applyIngressFoundation(
          A,
          { ...target(runScope, 4, "live"), type: "stop" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "cancel_requested", revision: 5 });
      expect(
        await applyIngressFoundation(
          A,
          {
            ...owner(runScope, 5, "live"),
            type: "terminal",
            status: "cancelled",
            terminalAttested: true,
          },
          paidProof,
        ),
      ).toMatchObject({ outcome: "terminal", revision: 6 });
      expect(await snapshot("running-fixture")).toMatchObject({
        revision: "6",
        openAttempts: 0,
        events: 0,
        stream: null,
        status: "idle",
      });
      await observer`update users set plan='builder_monthly' where id='fixture-owner'`;

      // Queue wins same chat lock before direct admission: no new attempt.
      const qs = await enroll("queue-first");
      const q = held(A);
      const queued = track(queue(q.db, "queue-first", "shared-queue-id", true));
      await waitHeld(q.entered, queued);
      const direct = track(
        applyIngressFoundation(
          B,
          admission(qs, 0, "q", "shared-queue-id"),
          paidProof,
        ),
      );
      await blocked(1);
      expect(await snapshot("queue-first")).toMatchObject({
        revision: "0",
        queue: 0,
        events: 0,
      });
      q.release.release();
      expect(await queued).toMatchObject({ kind: "accepted" });
      expect(await direct).toMatchObject({ outcome: "conflict", revision: 0 });
      expect(await snapshot("queue-first")).toMatchObject({
        revision: "0",
        queue: 1,
        events: 1,
        attempts: 0,
      });

      // Direct wins first: existing queue writer doesn't read attempt state,
      // so it can accept same logical ID. Preparation then rechecks queue
      // origin and refuses to turn that ambiguous row into an effect permit.
      const directScope = await enroll("direct-first");
      const df = held(A);
      const d = track(
        applyIngressFoundation(
          df.db,
          admission(directScope, 0, "df", "shared-direct-id"),
          paidProof,
        ),
      );
      await waitHeld(df.entered, d);
      const laterQueue = track(queue(B, "direct-first", "shared-direct-id"));
      await blocked(1);
      df.release.release();
      expect(await d).toMatchObject({ outcome: "accepted", revision: 1 });
      expect(await laterQueue).toMatchObject({ kind: "accepted" });
      await insertUser("direct-first", "shared-direct-id");
      expect(
        await applyIngressFoundation(
          A,
          { ...target(directScope, 1, "df"), type: "prepare" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 1 });
      // Existing journal admission remains queue-origin proof even after raw queue removal.
      await observer`update chats set queued_prompts='[]'::jsonb where id='direct-first'`;
      expect(
        await applyIngressFoundation(
          A,
          { ...target(directScope, 1, "df"), type: "prepare" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 1 });
      expect(
        await applyIngressFoundation(
          A,
          { ...target(directScope, 1, "df"), type: "stop" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "cancelled", revision: 2 });

      // Coordinated isolated writers: the direct-first winner retains
      // exclusive provenance for this exact message; unrelated IDs still queue.
      await observer`insert into chats(id,session_id,title,status) values ('direct-fenced','fixture-session','Direct fenced','idle'),('rollback-direct-fenced','fixture-session','Rollback direct fenced','idle'),('not-enrolled','fixture-session','Not enrolled','idle')`;
      expect(await queue(A, "not-enrolled", "unregistered", true)).toEqual({
        kind: "not_found",
      });
      const fencedScope = await enroll("direct-fenced");
      const fenced = held(A);
      const fencedDirect = track(
        applyIngressFoundation(
          fenced.db,
          admission(fencedScope, 0, "fenced", "shared-fenced-id"),
          paidProof,
        ),
      );
      await waitHeld(fenced.entered, fencedDirect);
      const fencedQueue = track(
        queue(B, "direct-fenced", "shared-fenced-id", true),
      );
      await blocked(1);
      fenced.release.release();
      expect(await fencedDirect).toMatchObject({
        outcome: "accepted",
        revision: 1,
      });
      expect(await fencedQueue).toEqual({ kind: "conflict" });
      expect(await snapshot("direct-fenced")).toMatchObject({
        revision: "1",
        attempts: 1,
        queue: 0,
        events: 0,
      });
      await insertUser("direct-fenced", "shared-fenced-id");
      expect(
        await applyIngressFoundation(
          A,
          { ...target(fencedScope, 1, "fenced"), type: "prepare" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "prepared", revision: 2 });
      const unrelated = await queue(B, "direct-fenced", "different-id", true);
      expect(unrelated).toMatchObject({
        kind: "accepted",
        receipt: { commandId: "different-id" },
      });
      expect(await queue(B, "direct-fenced", "different-id", true)).toEqual(
        unrelated,
      );
      expect(await snapshot("direct-fenced")).toMatchObject({
        revision: "2",
        attempts: 1,
        queue: 1,
        events: 1,
      });

      // A rolled-back direct admission does not leave a phantom conflict.
      const fencedRollbackScope = await enroll("rollback-direct-fenced");
      const rollbackEntered = gate();
      const rollbackRelease = gate();
      gates.push(rollbackRelease);
      const rolledBack = track(
        applyIngressFoundation(
          controlled(A, async () => {
            rollbackEntered.release();
            await rollbackRelease.wait;
            throw new Error("fixture rollback");
          }),
          admission(
            fencedRollbackScope,
            0,
            "rolled-back",
            "shared-rollback-id",
          ),
          paidProof,
        ),
      );
      await waitHeld(rollbackEntered, rolledBack);
      const winningQueue = track(
        queue(B, "rollback-direct-fenced", "shared-rollback-id", true),
      );
      await blocked(1);
      rollbackRelease.release();
      await expect(rolledBack).rejects.toThrow("fixture rollback");
      expect(await winningQueue).toMatchObject({
        kind: "accepted",
        receipt: { commandId: "shared-rollback-id" },
      });
      expect(await snapshot("rollback-direct-fenced")).toMatchObject({
        revision: "0",
        attempts: 0,
        queue: 1,
        events: 1,
      });
      expect(
        await applyIngressFoundation(
          A,
          admission(
            fencedRollbackScope,
            0,
            "next-direct",
            "shared-rollback-id",
          ),
          paidProof,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 0 });

      // Existing saved user row wins: normal queue admission dedupes consumed ID.
      const ps = await enroll("prepared-first");
      await insertUser("prepared-first", "msg-pf");
      expect(
        await applyIngressFoundation(A, admission(ps, 0, "pf"), paidProof),
      ).toMatchObject({ outcome: "accepted", revision: 1 });
      const p = held(A);
      const prepared = track(
        applyIngressFoundation(
          p.db,
          { ...target(ps, 1, "pf"), type: "prepare" },
          paidProof,
        ),
      );
      await waitHeld(p.entered, prepared);
      const qAfter = track(queue(B, "prepared-first", "msg-pf"));
      await blocked(1);
      p.release.release();
      expect(await prepared).toMatchObject({
        outcome: "prepared",
        revision: 2,
      });
      expect(await qAfter).toEqual({ kind: "accepted", queued: [] });
      expect(await snapshot("prepared-first")).toMatchObject({
        revision: "2",
        messages: 1,
        queue: 0,
        events: 0,
      });

      // Privacy: SQL computes only a boolean exact string-ID match. A
      // malformed item with an ID but no normal queue fields disqualifies
      // direct origin; numeric IDs and malformed top-level objects do not.
      await observer`insert into chats(id,session_id,title,status) values ('privacy-queue','fixture-session','Privacy queue','idle')`;
      const privacyScope = await enroll("privacy-queue");
      const sentinel = "SYNTHETIC_PAYLOAD_MUST_STAY_IN_POSTGRES";
      await observer`update chats set queued_prompts=${observer.json([null, 7, "noise", { id: "malformed-id", privatePayload: sentinel }])} where id='privacy-queue'`;
      observedQueries.length = 0;
      expect(
        await applyIngressFoundation(
          A,
          admission(privacyScope, 0, "privacy", "malformed-id"),
          paidProof,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 0 });
      const queueQueries = observedQueries.filter((q) =>
        q.query.includes("queued_prompts"),
      );
      expect(queueQueries).toHaveLength(1);
      expect(queueQueries[0]?.query).toMatch(/^select exists\s*\(/i);
      expect(queueQueries[0]?.query).toContain("jsonb_typeof");
      expect(JSON.stringify(observedQueries)).not.toContain(sentinel);
      expect(
        observedQueries.some((q) =>
          /select\s+"session_id",\s*"status",\s*"active_stream_id"\s+from "chats"/.test(
            q.query,
          ),
        ),
      ).toBe(true);
      await observer`update chats set queued_prompts=${observer.json({ id: "123", privatePayload: sentinel })} where id='privacy-queue'`;
      expect(
        await applyIngressFoundation(
          A,
          admission(privacyScope, 0, "privacy", "123"),
          paidProof,
        ),
      ).toMatchObject({ outcome: "accepted", revision: 1 });
      await insertUser("privacy-queue", "123");
      await observer`update chats set queued_prompts=${observer.json([{ id: 123, privatePayload: sentinel }])} where id='privacy-queue'`;
      expect(
        await applyIngressFoundation(
          A,
          { ...target(privacyScope, 1, "privacy"), type: "prepare" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "prepared", revision: 2 });
      await observer`update chats set queued_prompts=${observer.json([{ id: "123" }])} where id='privacy-queue'`;
      expect(
        await applyIngressFoundation(
          A,
          {
            ...reservation(privacyScope, 2, "privacy"),
            type: "reserve_dispatch",
          },
          paidProof,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 2 });
      // Legacy deletion locks a message before the chat. Hold a DELETE and
      // then let prepare acquire chat. NOWAIT rolls back, avoiding deadlock.
      const del = await enroll("delete-race");
      await insertUser("delete-race", "msg-del");
      expect(
        await applyIngressFoundation(A, admission(del, 0, "del"), paidProof),
      ).toMatchObject({ outcome: "accepted", revision: 1 });
      const delHeld = gate(),
        delRelease = gate();
      gates.push(delRelease);
      const deleting = track(
        b.begin(async (tx) => {
          await tx`delete from chat_messages where id='msg-del'`;
          delHeld.release();
          await delRelease.wait;
          await tx`update chats set updated_at=now() where id='delete-race'`;
        }),
      );
      await waitHeld(delHeld, deleting);
      await expect(
        applyIngressFoundation(
          A,
          { ...target(del, 1, "del"), type: "prepare" },
          paidProof,
        ),
      ).rejects.toMatchObject({ cause: { code: "55P03" } });
      expect(await snapshot("delete-race")).toMatchObject({
        revision: "1",
        messages: 1,
        openAttempts: 1,
      });
      delRelease.release();
      await deleting;
      expect(
        await applyIngressFoundation(
          A,
          { ...target(del, 1, "del"), type: "prepare" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 1 });
      await insertUser("delete-race", "msg-del");
      expect(
        await applyIngressFoundation(
          A,
          { ...target(del, 1, "del"), type: "prepare" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "prepared", revision: 2 });
      await observer`delete from chat_messages where id='msg-del'`;
      expect(
        await applyIngressFoundation(
          A,
          { ...reservation(del, 2, "del"), type: "reserve_dispatch" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 2 });
      expect(await snapshot("delete-race")).toMatchObject({
        revision: "2",
        messages: 0,
        openAttempts: 1,
        events: 0,
      });

      // Legacy chat ownership/status blocks new work even without a run ID.
      await observer`update chats set status='queued' where id='prepared-first'`;
      expect(
        await applyIngressFoundation(
          A,
          { ...reservation(ps, 2, "pf"), type: "reserve_dispatch" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "blocked", revision: 2 });
      await observer`update chats set status='idle',active_stream_id='legacy-stream' where id='prepared-first'`;
      expect(
        await applyIngressFoundation(
          A,
          { ...reservation(ps, 2, "pf"), type: "reserve_dispatch" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "blocked", revision: 2 });
      await observer`update chats set active_stream_id=null where id='prepared-first'`;
      // Manually reassigned session cannot re-enroll/settle previous tenant head.
      await observer`update sessions set user_id='fixture-other' where id='fixture-session'`;
      expect(
        await applyIngressFoundation(
          A,
          { ...target(ps, 2, "pf"), type: "stop" },
          paidProof,
        ),
      ).toEqual({ outcome: "not_found" });
      expect(
        await enrollIngressFoundation(A, {
          ...identity("prepared-first"),
          tenantId: "fixture-other",
        }),
      ).toEqual({ kind: "not_found" });
      await observer`update sessions set user_id='fixture-owner' where id='fixture-session'`;

      // Independent DB constraints reject malformed state and duplicate open.
      await expect(
        observer`insert into chat_ingress_attempts(chat_id,attempt_id,command_id,user_message_id,payload_hash,mode,status) values ('race','bad-open','bad-command','bad-message',${"a".repeat(64)},'new','pending')`.execute(),
      ).rejects.toThrow();
      await expect(
        observer`insert into chat_ingress_attempts(chat_id,attempt_id,command_id,user_message_id,payload_hash,mode,status) values ('queue-first','bad-state','bad-command','bad-message',${"a".repeat(64)},'new','completed')`.execute(),
      ).rejects.toThrow();
      const [noPayload] = await observer<
        { payload: string }[]
      >`select row_to_json(a)::text as payload from chat_ingress_attempts a where chat_id='race' and attempt_id='attempt-race'`;
      expect(noPayload?.payload).not.toContain("Synthetic fixture only");
      await observer`delete from chats where id='race'`;
      const [cascade] = await observer<
        { heads: number; attempts: number }[]
      >`select (select count(*)::int from chat_ingress_attempt_heads where chat_id='race') as heads,(select count(*)::int from chat_ingress_attempts where chat_id='race') as attempts`;
      expect(cascade).toEqual({ heads: 0, attempts: 0 });
      // A genuinely new chat row with a reused ID gets a new DB epoch;
      // the old scope cannot mutate or read its acceptance receipts.
      await observer`insert into chats (id,session_id,title,status) values ('race','fixture-session','Recreated','idle')`;
      const recreated = await enroll("race");
      expect(recreated.ownershipEpoch).not.toBe(scope.ownershipEpoch);
      expect(
        await applyIngressFoundation(A, admission(scope, 0, "race"), paidProof),
      ).toEqual({ outcome: "not_found" });
      expect(
        await applyIngressFoundation(
          A,
          admission(recreated, 0, "new-epoch"),
          paidProof,
        ),
      ).toMatchObject({ outcome: "accepted", revision: 1 });

      // The distinct release-bound reservation lives in the same exact locked
      // attempt row. It never changes legacy reservation behavior or authorizes
      // dispatch without the existing independently attested gate checks.
      await observer`insert into chats(id,session_id,title,status) values ('release-bound','fixture-session','Release bound','idle')`;
      const releaseScope = await enroll("release-bound");
      await insertUser("release-bound", "msg-release");
      const releaseAdmission = admission(releaseScope, 0, "release");
      expect(
        await applyIngressFoundation(A, releaseAdmission, paidProof),
      ).toMatchObject({ outcome: "accepted", revision: 1 });
      expect(
        await applyIngressFoundation(
          A,
          { ...target(releaseScope, 1, "release"), type: "prepare" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "prepared", revision: 2 });
      const releaseIdentity = {
        scope: releaseScope,
        attemptId: releaseAdmission.attemptId,
        commandId: releaseAdmission.commandId,
        userMessageId: releaseAdmission.userMessageId,
        payloadHash: releaseAdmission.payloadHash,
        mode: releaseAdmission.mode,
        releaseSha: "1".repeat(40),
        deploymentId: `entry-${"1".repeat(40)}`,
      };
      const witness = deriveIngressReleaseWitness(releaseIdentity)!;
      const otherRelease = deriveIngressReleaseWitness({
        ...releaseIdentity,
        releaseSha: "2".repeat(40),
        deploymentId: `entry-${"2".repeat(40)}`,
      })!;
      const reserveRelease = {
        ...target(releaseScope, 2, "release"),
        type: "reserve_dispatch" as const,
        reservationId: witness.reservationId,
      };
      expect(
        await applyIngressFoundation(A, reserveRelease, paidProof),
      ).toMatchObject({ outcome: "conflict", revision: 2 });
      expect(
        await applyIngressFoundation(
          A,
          reserveRelease,
          paidProof,
          otherRelease,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 2 });
      expect(
        await applyIngressFoundation(A, reserveRelease, paidProof, {
          ...witness,
          scope: {
            ...releaseScope,
            ownershipEpoch: "00000000-0000-0000-0000-000000000001",
          },
        }),
      ).toMatchObject({ outcome: "conflict", revision: 2 });
      expect(
        await applyIngressFoundation(
          A,
          { ...reserveRelease, reservationId: "legacy-reservation" },
          paidProof,
          witness,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 2 });
      expect(
        await applyIngressFoundation(A, reserveRelease, paidProof, witness),
      ).toMatchObject({ outcome: "dispatch_reserved", revision: 3 });
      expect(
        await applyIngressFoundation(
          A,
          { ...reserveRelease, expectedRevision: 3 },
          paidProof,
          witness,
        ),
      ).toMatchObject({ outcome: "reconcile_required", revision: 3 });
      expect(
        await applyIngressFoundation(
          A,
          {
            ...reserveRelease,
            expectedRevision: 3,
            reservationId: "legacy-reservation",
          },
          paidProof,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 3 });
      const unknownRelease = {
        ...reserveRelease,
        expectedRevision: 3,
        type: "dispatch_unknown" as const,
        dispatchOrdinal: 1,
        reason: "transport_unknown" as const,
      };
      expect(
        await applyIngressFoundation(
          A,
          unknownRelease,
          paidProof,
          otherRelease,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 3 });
      expect(
        await applyIngressFoundation(A, unknownRelease, paidProof, witness),
      ).toMatchObject({ outcome: "unknown_recorded", revision: 4 });
      const observedRelease = {
        ...owner(releaseScope, 4, "release"),
        reservationId: witness.reservationId,
        type: "observe_run" as const,
      };
      expect(
        await applyIngressFoundation(A, observedRelease, paidProof),
      ).toMatchObject({ outcome: "conflict", revision: 4 });
      expect(
        await applyIngressFoundation(
          A,
          observedRelease,
          paidProof,
          otherRelease,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 4 });
      expect(
        await applyIngressFoundation(
          A,
          { ...observedRelease, ownerAttested: false },
          paidProof,
          witness,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 4 });
      expect(
        await applyIngressFoundation(A, observedRelease, paidProof, witness),
      ).toMatchObject({ outcome: "run_observed", revision: 5 });
      const releaseGate = {
        ...observedRelease,
        expectedRevision: 5,
        type: "claim_gate" as const,
        gateId: "gate-release",
        executorAttested: true,
      };
      expect(
        await applyIngressFoundation(A, releaseGate, paidProof, otherRelease),
      ).toMatchObject({ outcome: "conflict", revision: 5 });
      for (const badWitness of [
        { ...witness, attemptId: "another-attempt" },
        { ...witness, deploymentId: "latest" },
        { ...witness, scope: { ...releaseScope, tenantId: "fixture-other" } },
      ]) {
        expect(
          await applyIngressFoundation(A, releaseGate, paidProof, badWitness),
        ).toMatchObject({ outcome: "conflict", revision: 5 });
      }
      expect(
        await applyIngressFoundation(
          A,
          { ...releaseGate, executorAttested: false },
          paidProof,
          witness,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 5 });
      expect(
        await applyIngressFoundation(A, releaseGate, paidProof, witness),
      ).toMatchObject({ outcome: "gate_claimed", revision: 6 });
      expect(
        await applyIngressFoundation(
          A,
          { ...releaseGate, expectedRevision: 6 },
          paidProof,
          witness,
        ),
      ).toMatchObject({ outcome: "gate_replayed", revision: 6 });
      expect(
        await applyIngressFoundation(
          A,
          { ...releaseGate, expectedRevision: 6 },
          paidProof,
          otherRelease,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 6 });
      expect(
        await applyIngressFoundation(
          A,
          { ...releaseGate, expectedRevision: 6, runId: "different-run" },
          paidProof,
          witness,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 6 });
      expect(
        await applyIngressFoundation(
          A,
          { ...target(releaseScope, 6, "release"), type: "stop" },
          paidProof,
        ),
      ).toMatchObject({ outcome: "cancel_requested", revision: 7 });
      const releaseTerminal = {
        ...observedRelease,
        expectedRevision: 7,
        type: "terminal" as const,
        status: "cancelled" as const,
        terminalAttested: true,
      };
      expect(
        await applyIngressFoundation(
          A,
          releaseTerminal,
          paidProof,
          otherRelease,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 7 });
      expect(
        await applyIngressFoundation(A, releaseTerminal, paidProof, witness),
      ).toMatchObject({ outcome: "terminal", revision: 8 });
    } finally {
      for (const g of gates) g.release();
      await Promise.allSettled(pending);
      await Promise.allSettled(
        clients.map((client) => client.end({ timeout: 2 })),
      );
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end({ timeout: 2 });
    }
  },
  90_000,
);
