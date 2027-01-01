import { expect, mock, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";
import { admitQueuedPrompt } from "./queue-continuity";
import {
  admitStagedQueueIngressFoundation,
  applyIngressFoundation,
  enrollIngressFoundation,
  prepareStagedQueueIngressFoundation,
} from "./ingress-attempt-foundation";
import { readQueueMaterializationV2 } from "./queued-materialization-v2";
import type { QueuedPrompt } from "@/lib/chat/queue-mutations";
import { deriveIngressReleaseWitness } from "@/lib/chat/continuity-eval/ingress-release-binding";

const raw = process.env.QUEUE_CONTINUITY_TEST_PORT;
const port = raw && /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
const migrations = join(dirname(fileURLToPath(import.meta.url)), "migrations");

test.skipIf(!(port > 0 && port <= 65_535))(
  "native PostgreSQL staged queue V2: exact first receipt, lookup-only, race, rollback, lifetime deletion and V1 quarantine",
  async () => {
    const database = `entry_queue_v2_${crypto.randomUUID().replaceAll("-", "")}`;
    const opts = {
      host: "127.0.0.1",
      port,
      user: process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres",
      connect_timeout: 3,
      max: 4,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    let sql: ReturnType<typeof postgres> | undefined;
    let migrationSql: ReturnType<typeof postgres> | undefined;
    let writerSql: ReturnType<typeof postgres> | undefined;
    let created = false;
    const pilot = process.env.ENTRY_CONTINUITY_SHADOW_USER_ID;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      const observer = postgres({ ...opts, database });
      sql = observer;
      const migrator = postgres({ ...opts, database, max: 1 });
      const lockWriter = postgres({ ...opts, database, max: 1 });
      migrationSql = migrator;
      writerSql = lockWriter;
      const db = drizzle(observer, { schema });
      const migration = async (name: string) => {
        for (const statement of (
          await readFile(join(migrations, name), "utf8")
        ).split("--> statement-breakpoint"))
          if (statement.trim()) await migrator.unsafe(statement);
      };
      for (const name of (await readdir(migrations))
        .filter(
          (n) => /^\d{4}_.*\.sql$/.test(n) && Number(n.slice(0, 4)) <= 106,
        )
        .sort())
        await migration(name);
      const v2Migration = "0119_ordinary_mesmero.sql";
      const migrationSettings = async () =>
        (
          await migrator`select current_setting('search_path') as path,current_setting('lock_timeout') as timeout`
        )[0];
      const beforeShape = (
        await observer`select pg_get_constraintdef(oid,false) as shape from pg_constraint where conrelid='public.chat_continuity_events'::regclass and conname='chat_continuity_event_v1_shape'`
      )[0];
      const absentV2 = async () => {
        expect(
          (
            await observer`select to_regclass('public.chat_queue_materialization_bindings')::text as relation`
          )[0]?.relation,
        ).toBeNull();
        expect(
          (
            await observer`select pg_get_constraintdef(oid,false) as shape from pg_constraint where conrelid='public.chat_continuity_events'::regclass and conname='chat_continuity_event_v1_shape'`
          )[0],
        ).toEqual(beforeShape);
      };
      await migrator.unsafe("set search_path = pg_catalog,public");
      await migrator.unsafe("set lock_timeout = '123ms'");
      const initialSettings = await migrationSettings();
      expect(initialSettings?.timeout).toBe("123ms");

      // Reproduce the prior inversion without racing wall-clock timings:
      // legacy writer owns message-table ROW EXCLUSIVE, then needs events.
      // Migration must fail before taking the event lock, not deadlock it.
      await lockWriter.begin(async (tx) => {
        await tx.unsafe(
          "lock table public.chat_messages in row exclusive mode",
        );
        await expect(migration(v2Migration)).rejects.toMatchObject({
          code: "55P03",
        });
        await tx.unsafe(
          "lock table public.chat_continuity_events in row exclusive mode nowait",
        );
      });
      await absentV2();
      expect(await migrationSettings()).toEqual(initialSettings);

      // Opposite legacy order: migration can acquire its first lock, but
      // must refuse events without waiting and release messages on rollback.
      await lockWriter.begin(async (tx) => {
        await tx.unsafe(
          "lock table public.chat_continuity_events in row exclusive mode",
        );
        await expect(migration(v2Migration)).rejects.toMatchObject({
          code: "55P03",
        });
        await tx.unsafe(
          "lock table public.chat_messages in row exclusive mode nowait",
        );
      });
      await absentV2();
      expect(await migrationSettings()).toEqual(initialSettings);

      // Another migration owns the advisory lock; fail without table locks.
      await lockWriter.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtextextended('entry:0119_queue_materialization_v2',0))`;
        await expect(migration(v2Migration)).rejects.toMatchObject({
          code: "55P03",
        });
        await tx.unsafe(
          "lock table public.chat_messages in row exclusive mode nowait",
        );
        await tx.unsafe(
          "lock table public.chat_continuity_events in row exclusive mode nowait",
        );
      });
      await absentV2();
      expect(await migrationSettings()).toEqual(initialSettings);

      // Wrong preexisting relation must not loosen existing V1 shape.
      await observer`create table chat_queue_materialization_bindings(message_id text primary key)`;
      await expect(migration(v2Migration)).rejects.toMatchObject({
        code: "P0001",
      });
      await observer`drop table chat_queue_materialization_bindings`;
      await migration(v2Migration);
      expect(await migrationSettings()).toEqual(initialSettings);
      await migrator.unsafe("set lock_timeout = '0'");
      const uncappedSettings = await migrationSettings();
      expect(uncappedSettings?.timeout).toBe("0");
      await migration(v2Migration); // lost DDL acknowledgement, exact replay
      expect(await migrationSettings()).toEqual(uncappedSettings);

      // Replay also refuses a busy binding relation after taking message
      // and event locks, then releases those acquired locks on failure.
      await lockWriter.begin(async (tx) => {
        await tx.unsafe(
          "lock table public.chat_queue_materialization_bindings in row exclusive mode",
        );
        await expect(migration(v2Migration)).rejects.toMatchObject({
          code: "55P03",
        });
        await tx.unsafe(
          "lock table public.chat_messages in row exclusive mode nowait",
        );
        await tx.unsafe(
          "lock table public.chat_continuity_events in row exclusive mode nowait",
        );
      });
      expect(await migrationSettings()).toEqual(uncappedSettings);
      await migration(v2Migration);
      expect(await migrationSettings()).toEqual(uncappedSettings);
      await observer`alter table chat_queue_materialization_bindings alter column sequence drop not null`;
      await expect(migration(v2Migration)).rejects.toMatchObject({
        code: "P0001",
      });
      await observer`alter table chat_queue_materialization_bindings alter column sequence set not null`;
      await migration(v2Migration);
      await observer.unsafe(
        'alter table chat_queue_materialization_bindings alter column chat_id type text collate "C"',
      );
      await expect(migration(v2Migration)).rejects.toMatchObject({
        code: "P0001",
      });
      await observer.unsafe(
        'alter table chat_queue_materialization_bindings alter column chat_id type text collate "default"',
      );
      await migration(v2Migration);
      await observer`insert into users(id,username,plan) values ('fixture-owner','owner','builder_monthly')`;
      await observer`insert into sessions(id,user_id,title) values ('fixture-session','fixture-owner','Fixture')`;
      process.env.ENTRY_CONTINUITY_SHADOW_USER_ID = "fixture-owner";
      mock.module("server-only", () => ({}));
      let loseCommitAcknowledgement = false;
      const dequeueDb = new Proxy(db, {
        get(target, key) {
          if (key === "transaction")
            return async (
              callback: Parameters<typeof db.transaction>[0],
              config?: Parameters<typeof db.transaction>[1],
            ) => {
              const result = await db.transaction(callback, config);
              if (loseCommitAcknowledgement) {
                loseCommitAcknowledgement = false;
                throw new Error(
                  "fixture materialization commit acknowledgement lost",
                );
              }
              return result;
            };
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      mock.module("@/lib/db/client", () => ({ db: dequeueDb }));
      const { dequeueQueuedPromptWithAdmission: dequeue } =
        await import("@/app/workflows/chat-post-finish");
      const makeScope = async (chatId: string) => {
        await observer`insert into chats(id,session_id,title,status) values (${chatId},'fixture-session','Fixture','idle')`;
        const own = {
          chatId,
          sessionId: "fixture-session",
          userId: "fixture-owner",
        };
        const enrolled = await enrollIngressFoundation(db, {
          chatId,
          sessionId: own.sessionId,
          tenantId: own.userId,
        });
        expect(enrolled.kind).toBe("ready");
        if (enrolled.kind !== "ready") throw new Error("Fixture not enrolled");
        return { ...own, ownershipEpoch: enrolled.scope.ownershipEpoch };
      };
      const prompt = (id: string): QueuedPrompt => ({
        id,
        text: `Build ${id}`,
        payload: { text: `Build ${id}` },
        modelId: "model-a",
        reasoningEffort: "low",
        createdAt: "2026-01-01T00:00:00Z",
      });
      type Scope = Awaited<ReturnType<typeof makeScope>>;
      const add = async (scope: Scope, p: QueuedPrompt) => {
        expect(
          await admitQueuedPrompt(db, {
            ...scope,
            prompt: p,
            clientSuppliedId: true,
            shadowEnabled: true,
            ingressFence: true,
          }),
        ).toMatchObject({ kind: "accepted" });
      };
      const run = (
        scope: Scope,
        id: string,
        ownershipEpoch = scope.ownershipEpoch,
      ) =>
        dequeue(scope.chatId, {
          ...scope,
          kind: "interactive",
          stagedMaterializationV2: {
            ownershipEpoch,
            expectedRevision: 0,
            expectedMessageId: id,
          },
        });
      const read = (scope: Scope, p: QueuedPrompt) =>
        readQueueMaterializationV2(
          db,
          scope,
          { id: p.id, role: "user", parts: [{ type: "text", text: p.text }] },
          p.modelId ?? null,
          p.reasoningEffort ?? null,
        );
      const snapshot = async (scope: Scope) =>
        (
          await observer`
        select (select count(*)::int from chat_messages m where m.chat_id=c.id) as messages,
          (select count(*)::int from chat_queue_materialization_bindings b where b.chat_id=c.id) as bindings,
          (select count(*)::int from chat_continuity_events e where e.chat_id=c.id and e.version=2) as v2,
          (select coalesce(max(e.sequence),0)::text from chat_continuity_events e where e.chat_id=c.id) as generation,
          coalesce(jsonb_array_length(c.queued_prompts),0)::int as queued
        from chats c where c.id=${scope.chatId}`
        )[0];
      const firstScope = await makeScope("first-chat");
      const p = prompt("first");
      const p2 = prompt("second");
      await add(firstScope, p);
      await add(firstScope, p2);
      await expect(run(firstScope, p.id, crypto.randomUUID())).rejects.toThrow(
        "Queue materialization V2 is not eligible",
      );
      expect(await snapshot(firstScope)).toMatchObject({
        messages: 0,
        bindings: 0,
        v2: 0,
        generation: "2",
        queued: 2,
      });
      const raced = await Promise.allSettled([
        run(firstScope, p.id),
        run(firstScope, p.id),
      ]);
      const successes = raced.flatMap((r) =>
        r.status === "fulfilled" && r.value.stagedMaterializationReceipt
          ? [r.value.stagedMaterializationReceipt]
          : [],
      );
      expect(successes).toHaveLength(1);
      const receipt = successes[0]!;
      expect(receipt).toMatchObject({
        version: 2,
        generation: "3",
        userMessageId: p.id,
        digest: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(await snapshot(firstScope)).toMatchObject({
        messages: 1,
        bindings: 1,
        v2: 1,
        generation: "3",
        queued: 1,
      });
      // Exact lookup after response loss, not a second materialization.
      expect(await read(firstScope, p)).toEqual(receipt);
      expect(await read(firstScope, { ...p, text: "changed" })).toBeNull();
      expect(await read(firstScope, { ...p, modelId: "model-b" })).toBeNull();
      expect(
        await read(firstScope, { ...p, reasoningEffort: "high" }),
      ).toBeNull();
      expect(
        await read({ ...firstScope, ownershipEpoch: crypto.randomUUID() }, p),
      ).toBeNull();
      await expect(run(firstScope, p.id)).rejects.toThrow(
        "Queue materialization V2 is not eligible",
      );
      // Independent DB constraints: V1 and V2 cannot share a materialized
      // logical ID, and unrelated event kinds cannot be relabelled V2.
      await expect(
        observer`insert into chat_continuity_events(chat_id,sequence,tenant_id,version,kind,command_id,payload_hash,queue_after_count) values (${firstScope.chatId},99,${firstScope.userId},1,'queued_prompt_materialized',${p.id},${"a".repeat(64)},0)`.execute(),
      ).rejects.toMatchObject({ code: "23505" });
      await expect(
        observer`insert into chat_continuity_events(chat_id,sequence,tenant_id,version,kind,command_id,payload_hash,queue_after_count) values (${firstScope.chatId},99,${firstScope.userId},2,'queue_prompt_accepted','invalid-v2',${"a".repeat(64)},1)`.execute(),
      ).rejects.toMatchObject({ code: "23514" });
      const second = await run(firstScope, p2.id);
      expect(second.stagedMaterializationReceipt).toMatchObject({
        generation: "4",
        userMessageId: p2.id,
      });
      expect(await snapshot(firstScope)).toMatchObject({
        messages: 2,
        bindings: 2,
        v2: 2,
        generation: "4",
        queued: 0,
      });
      // Delete and reconstruct an identical row WITH copied metadata: the
      // FK lifetime binding disappears, and V2 journal generation stays.
      const [saved] =
        await observer`select parts,metadata from chat_messages where id=${p.id}`;
      await observer`delete from chat_messages where id=${p.id}`;
      await observer`insert into chat_messages(id,chat_id,role,parts,metadata) values (${p.id},${firstScope.chatId},'user',${JSON.stringify(saved!.parts)}::jsonb,${JSON.stringify(saved!.metadata)}::jsonb)`;
      expect(await read(firstScope, p)).toBeNull();
      await observer`update chats set queued_prompts=${JSON.stringify([p])}::jsonb where id=${firstScope.chatId}`;
      await expect(run(firstScope, p.id)).rejects.toThrow(
        "Queue materialization V2 is not eligible",
      );
      expect(await snapshot(firstScope)).toMatchObject({
        messages: 2,
        bindings: 1,
        v2: 2,
        generation: "4",
        queued: 1,
      });

      // V1 fact blocks a same-ID V2 upgrade even after user deletion.
      const legacy = await makeScope("legacy");
      const legacyPrompt = prompt("legacy-prompt");
      await add(legacy, legacyPrompt);
      expect(
        (await dequeue(legacy.chatId, { ...legacy, kind: "interactive" }))
          .dequeued?.message.id,
      ).toBe(legacyPrompt.id);
      await observer`delete from chat_messages where id=${legacyPrompt.id}`;
      await observer`update chats set queued_prompts=${JSON.stringify([legacyPrompt])}::jsonb where id=${legacy.chatId}`;
      await expect(run(legacy, legacyPrompt.id)).rejects.toThrow(
        "Queue materialization V2 is not eligible",
      );
      expect(await snapshot(legacy)).toMatchObject({
        messages: 0,
        bindings: 0,
        v2: 0,
        generation: "2",
        queued: 1,
      });
      expect(await read(legacy, legacyPrompt)).toBeNull();

      const rollback = await makeScope("rollback");
      const rp = prompt("rollback-prompt");
      await add(rollback, rp);
      await observer.unsafe(
        "create function fixture_skip_binding() returns trigger language plpgsql as $$ begin return null; end $$",
      );
      await observer.unsafe(
        "create trigger fixture_skip_binding before insert on chat_queue_materialization_bindings for each row execute function fixture_skip_binding()",
      );
      await expect(run(rollback, rp.id)).rejects.toThrow(
        "Queue materialization V2 lifetime binding was not applied",
      );
      expect(await snapshot(rollback)).toMatchObject({
        messages: 0,
        bindings: 0,
        v2: 0,
        generation: "1",
        queued: 1,
      });
      await observer.unsafe(
        "drop trigger fixture_skip_binding on chat_queue_materialization_bindings",
      );
      expect(
        (await run(rollback, rp.id)).stagedMaterializationReceipt,
      ).toMatchObject({ generation: "2" });
      expect(await snapshot(rollback)).toMatchObject({
        messages: 1,
        bindings: 1,
        v2: 1,
        generation: "2",
        queued: 0,
      });
      // Actual app transaction commit succeeds, then its caller loses the
      // acknowledgement. Only exact lookup can recover the receipt.
      const uncertain = await makeScope("uncertain");
      const up = prompt("uncertain-prompt");
      await add(uncertain, up);
      loseCommitAcknowledgement = true;
      await expect(run(uncertain, up.id)).rejects.toThrow(
        "fixture materialization commit acknowledgement lost",
      );
      expect(await snapshot(uncertain)).toMatchObject({
        messages: 1,
        bindings: 1,
        v2: 1,
        generation: "2",
        queued: 0,
      });
      expect(await read(uncertain, up)).toMatchObject({
        generation: "2",
        userMessageId: up.id,
      });
      expect((await run(uncertain, up.id)).dequeued).toBeNull();
      expect(await snapshot(uncertain)).toMatchObject({
        messages: 1,
        bindings: 1,
        v2: 1,
        generation: "2",
        queued: 0,
      });

      const savedScope = await makeScope("legacy-row");
      const savedPrompt = prompt("legacy-row-prompt");
      await add(savedScope, savedPrompt);
      await observer`insert into chat_messages(id,chat_id,role,parts) values (${savedPrompt.id},${savedScope.chatId},'user',${JSON.stringify([{ type: "text", text: savedPrompt.text }])}::jsonb)`;
      await expect(run(savedScope, savedPrompt.id)).rejects.toThrow(
        "Queue materialization V2 requires first insertion",
      );
      expect(await snapshot(savedScope)).toMatchObject({
        messages: 1,
        bindings: 0,
        v2: 0,
        generation: "1",
        queued: 1,
      });

      const incumbent = await makeScope("incumbent");
      const incumbentPrompt = prompt("incumbent-prompt");
      await add(incumbent, incumbentPrompt);
      expect(
        await applyIngressFoundation(
          db,
          {
            type: "admit",
            scope: {
              chatId: incumbent.chatId,
              sessionId: incumbent.sessionId,
              tenantId: incumbent.userId,
              ownershipEpoch: incumbent.ownershipEpoch,
            },
            expectedRevision: 0,
            attemptId: "fixture-direct-attempt",
            commandId: "fixture-direct-command",
            userMessageId: "fixture-direct-message",
            mode: "new",
            payloadHash: "a".repeat(64),
          },
          { allowed: true, plan: "builder_monthly", isAdmin: false },
        ),
      ).toMatchObject({ outcome: "accepted", revision: 1 });
      await expect(
        dequeue(incumbent.chatId, {
          ...incumbent,
          kind: "interactive",
          stagedMaterializationV2: {
            ownershipEpoch: incumbent.ownershipEpoch,
            expectedRevision: 1,
            expectedMessageId: incumbentPrompt.id,
          },
        }),
      ).rejects.toThrow("Queue materialization V2 is not eligible");
      expect(await snapshot(incumbent)).toMatchObject({
        messages: 0,
        bindings: 0,
        v2: 0,
        generation: "1",
        queued: 1,
      });
      // New staged queue admission shares the exact existing attempt ledger.
      // No prepare/reserve/gate is enabled for a queue-origin attempt.
      const staged = await makeScope("staged-admission");
      const sp = prompt("staged-prompt");
      await add(staged, sp);
      const sr = (await run(staged, sp.id)).stagedMaterializationReceipt!;
      const stagedScope = {
        chatId: staged.chatId,
        sessionId: staged.sessionId,
        tenantId: staged.userId,
        ownershipEpoch: staged.ownershipEpoch,
      };
      const admission = {
        type: "admit" as const,
        mode: "new" as const,
        scope: stagedScope,
        expectedRevision: 0,
        attemptId: "queue-attempt",
        commandId: "queue-command",
        userMessageId: sp.id,
        payloadHash: sr.digest,
      };
      const origin = {
        message: {
          id: sp.id,
          role: "user" as const,
          parts: [{ type: "text" as const, text: sp.text }],
        },
        modelId: sp.modelId ?? null,
        reasoningEffort: sp.reasoningEffort ?? null,
        generation: sr.generation,
      };
      const allowed = {
        allowed: true,
        plan: "builder_monthly" as const,
        isAdmin: false,
      };
      const admit = (c = admission, o = origin) =>
        admitStagedQueueIngressFoundation(db, c, allowed, o);
      const ledger = async () =>
        (
          await observer`select h.revision::text as revision,count(a.attempt_id)::int as attempts,count(a.reservation_id)::int as reservations from chat_ingress_attempt_heads h left join chat_ingress_attempts a on a.chat_id=h.chat_id where h.chat_id=${staged.chatId} group by h.revision`
        )[0];
      expect(await admit({ ...admission, expectedRevision: 9 })).toMatchObject({
        outcome: "stale",
        revision: 0,
      });
      expect(
        await admit({
          ...admission,
          scope: { ...stagedScope, ownershipEpoch: crypto.randomUUID() },
        }),
      ).toMatchObject({ outcome: "not_found" });
      expect(
        await admit({ ...admission, payloadHash: "b".repeat(64) }),
      ).toMatchObject({ outcome: "conflict", revision: 0 });
      expect(
        await admit(admission, { ...origin, generation: "9" }),
      ).toMatchObject({ outcome: "conflict", revision: 0 });
      expect(
        await admit(admission, { ...origin, modelId: "wrong" }),
      ).toMatchObject({ outcome: "conflict", revision: 0 });
      expect(
        await admit(admission, { ...origin, reasoningEffort: "high" }),
      ).toMatchObject({ outcome: "conflict", revision: 0 });
      expect(
        await admit(admission, {
          ...origin,
          message: {
            ...origin.message,
            parts: [{ type: "text", text: "wrong" }],
          },
        }),
      ).toMatchObject({ outcome: "conflict", revision: 0 });
      expect(
        await admitStagedQueueIngressFoundation(
          db,
          admission,
          { ...allowed, allowed: false },
          origin,
        ),
      ).toMatchObject({ outcome: "blocked", revision: 0 });
      await observer`update chats set queued_prompts=${JSON.stringify([sp])}::jsonb where id=${staged.chatId}`;
      expect(await admit()).toMatchObject({ outcome: "conflict", revision: 0 });
      await observer`update chats set queued_prompts='{}'::jsonb where id=${staged.chatId}`;
      expect(await admit()).toMatchObject({ outcome: "conflict", revision: 0 });
      await observer`update chats set queued_prompts='[{}]'::jsonb where id=${staged.chatId}`;
      expect(await admit()).toMatchObject({ outcome: "conflict", revision: 0 });
      await observer`update chats set queued_prompts='[]'::jsonb where id=${staged.chatId}`;
      await lockWriter.begin(async (tx) => {
        await tx`select id from chat_messages where id=${sp.id} for update`;
        await expect(admit()).rejects.toMatchObject({
          cause: { code: "55P03" },
        });
      });
      await observer`update sessions set status='archived' where id=${staged.sessionId}`;
      expect(await admit()).toMatchObject({ outcome: "blocked", revision: 0 });
      await observer`update sessions set status='completed' where id=${staged.sessionId}`;
      expect(
        await applyIngressFoundation(db, admission, allowed),
      ).toMatchObject({ outcome: "conflict", revision: 0 });
      expect(await ledger()).toEqual({
        revision: "0",
        attempts: 0,
        reservations: 0,
      });
      // Actual native commit followed by deliberately lost caller acknowledgement.
      loseCommitAcknowledgement = true;
      await expect(
        admitStagedQueueIngressFoundation(
          dequeueDb,
          admission,
          allowed,
          origin,
        ),
      ).rejects.toThrow("fixture materialization commit acknowledgement lost");
      expect(await ledger()).toEqual({
        revision: "1",
        attempts: 1,
        reservations: 0,
      });
      expect(await admit()).toMatchObject({
        outcome: "receipt",
        revision: 1,
        attemptId: admission.attemptId,
      });
      expect(
        await applyIngressFoundation(db, admission, allowed),
      ).toMatchObject({ outcome: "conflict", revision: 1 });
      expect(
        await admit({
          ...admission,
          attemptId: "other-queue-attempt",
          commandId: "other-queue-command",
          expectedRevision: 1,
        }),
      ).toMatchObject({ outcome: "blocked", revision: 1 });
      expect(
        await applyIngressFoundation(
          db,
          {
            type: "prepare",
            scope: stagedScope,
            attemptId: admission.attemptId,
            expectedRevision: 1,
          },
          allowed,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 1 });
      expect(
        await applyIngressFoundation(
          db,
          {
            type: "reserve_dispatch",
            scope: stagedScope,
            attemptId: admission.attemptId,
            expectedRevision: 1,
            reservationId: "unverified-release",
          },
          allowed,
        ),
      ).toMatchObject({ outcome: "reconcile_required", revision: 1 });
      expect(await ledger()).toEqual({
        revision: "1",
        attempts: 1,
        reservations: 0,
      });
      // Independent negative: mutable caller origin must never recertify a different logical ID while transaction awaits.
      const swapped = await makeScope("mutable-staged-admission");
      const actualPrompt = prompt("mutable-actual");
      await add(swapped, actualPrompt);
      const actualReceipt = (await run(swapped, actualPrompt.id))
        .stagedMaterializationReceipt!;
      const otherLogicalId = "mutable-unmaterialized";
      const mutableCommand = {
        ...admission,
        scope: {
          chatId: swapped.chatId,
          sessionId: swapped.sessionId,
          tenantId: swapped.userId,
          ownershipEpoch: swapped.ownershipEpoch,
        },
        userMessageId: otherLogicalId,
        payloadHash: actualReceipt.digest,
      };
      const mutableOrigin = {
        ...origin,
        generation: actualReceipt.generation,
        message: {
          id: otherLogicalId,
          role: "user" as const,
          parts: [{ type: "text" as const, text: "unmaterialized" }],
        },
      };
      const afterCall = (mutate: () => void) =>
        new Proxy(db, {
          get(target, key) {
            if (key === "transaction")
              return async (
                callback: Parameters<typeof db.transaction>[0],
                config?: Parameters<typeof db.transaction>[1],
              ) => {
                await Promise.resolve();
                mutate();
                return db.transaction(callback, config);
              };
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      const mutatedResult = await admitStagedQueueIngressFoundation(
        afterCall(() => {
          mutableOrigin.message = {
            id: actualPrompt.id,
            role: "user",
            parts: [{ type: "text", text: actualPrompt.text }],
          };
        }),
        mutableCommand,
        allowed,
        mutableOrigin,
      );
      const wrongAttempt =
        await observer`select user_message_id,payload_hash,status from chat_ingress_attempts where chat_id=${swapped.chatId}`;
      expect(mutatedResult.outcome).toBe("conflict");
      expect(wrongAttempt).toHaveLength(0);
      // A valid original input stays bound even when its caller changes
      // nested parts, the command/owner epoch, entitlement and settings
      // while transaction creation is suspended.
      const originalCommand = {
        ...mutableCommand,
        userMessageId: actualPrompt.id,
        scope: { ...mutableCommand.scope },
      };
      const originalOrigin = {
        ...mutableOrigin,
        message: {
          id: actualPrompt.id,
          role: "user" as const,
          parts: [{ type: "text" as const, text: actualPrompt.text }],
        },
      };
      const originalProof = { ...allowed };
      const preserved = await admitStagedQueueIngressFoundation(
        afterCall(() => {
          originalCommand.scope.chatId = "wrong-chat";
          originalCommand.userMessageId = "wrong-message";
          originalCommand.payloadHash = "a".repeat(64);
          originalOrigin.message.parts[0]!.text = "changed nested text";
          originalOrigin.modelId = "wrong-model";
          originalOrigin.generation = "99";
          originalProof.allowed = false;
        }),
        originalCommand,
        originalProof,
        originalOrigin,
      );
      expect(preserved).toMatchObject({ outcome: "accepted", revision: 1 });
      expect(
        Array.from(
          await observer`select user_message_id,payload_hash,status from chat_ingress_attempts where chat_id=${swapped.chatId}`,
        ),
      ).toEqual([
        {
          user_message_id: actualPrompt.id,
          payload_hash: actualReceipt.digest,
          status: "pending",
        },
      ]);
      const readScope = { ...swapped };
      const readMessage = {
        id: actualPrompt.id,
        role: "user" as const,
        parts: [{ type: "text" as const, text: actualPrompt.text }],
      };
      expect(
        await readQueueMaterializationV2(
          afterCall(() => {
            readScope.chatId = "wrong-chat";
            readMessage.parts[0]!.text = "changed";
          }),
          readScope,
          readMessage,
          actualPrompt.modelId ?? null,
          actualPrompt.reasoningEffort ?? null,
        ),
      ).toEqual(actualReceipt);

      const directScope = await makeScope("mutable-direct");
      const directCommand = {
        ...admission,
        scope: {
          chatId: directScope.chatId,
          sessionId: directScope.sessionId,
          tenantId: directScope.userId,
          ownershipEpoch: directScope.ownershipEpoch,
        },
        userMessageId: "direct-mutable-original",
      };
      const directProof = { ...allowed };
      expect(
        await applyIngressFoundation(
          afterCall(() => {
            directCommand.scope.chatId = "wrong-chat";
            directCommand.userMessageId = "wrong-id";
            directProof.allowed = false;
          }),
          directCommand,
          directProof,
        ),
      ).toMatchObject({ outcome: "accepted", revision: 1 });
      expect(
        Array.from(
          await observer`select user_message_id from chat_ingress_attempts where chat_id=${directScope.chatId}`,
        ),
      ).toEqual([{ user_message_id: "direct-mutable-original" }]);

      const dequeueScope = await makeScope("mutable-dequeue");
      const dq = prompt("mutable-dequeue-original");
      await add(dequeueScope, dq);
      const expected = {
        ...dequeueScope,
        kind: "interactive",
        stagedMaterializationV2: {
          ownershipEpoch: dequeueScope.ownershipEpoch,
          expectedMessageId: dq.id,
          expectedRevision: 0,
        },
      };
      const pending = dequeue(dequeueScope.chatId, expected);
      expected.userId = "wrong-owner";
      expected.stagedMaterializationV2.expectedMessageId = "wrong-message";
      expect((await pending).stagedMaterializationReceipt).toMatchObject({
        userMessageId: dq.id,
        generation: "2",
      });
      // Recreate exact body + metadata after original row lifetime ended.
      const [stagedSaved] =
        await observer`select parts,metadata from chat_messages where id=${sp.id}`;
      await observer`delete from chat_messages where id=${sp.id}`;
      await observer`insert into chat_messages(id,chat_id,role,parts,metadata) values (${sp.id},${staged.chatId},'user',${JSON.stringify(stagedSaved!.parts)}::jsonb,${JSON.stringify(stagedSaved!.metadata)}::jsonb)`;
      expect(await admit()).toMatchObject({ outcome: "conflict", revision: 1 });
      expect(await ledger()).toEqual({
        revision: "1",
        attempts: 1,
        reservations: 0,
      });
      expect(
        await applyIngressFoundation(
          db,
          {
            type: "stop",
            scope: stagedScope,
            attemptId: admission.attemptId,
            expectedRevision: 1,
          },
          allowed,
        ),
      ).toMatchObject({ outcome: "cancelled", revision: 2 });

      const ordered = await makeScope("ordered-admission");
      const op1 = prompt("ordered-first"),
        op2 = prompt("ordered-second");
      await add(ordered, op1);
      await add(ordered, op2);
      const or1 = (await run(ordered, op1.id)).stagedMaterializationReceipt!;
      const or2 = (await run(ordered, op2.id)).stagedMaterializationReceipt!;
      const orderedScope = {
        chatId: ordered.chatId,
        sessionId: ordered.sessionId,
        tenantId: ordered.userId,
        ownershipEpoch: ordered.ownershipEpoch,
      };
      const orderedAdmit = (
        p: QueuedPrompt,
        r: typeof or1,
        expectedRevision: number,
      ) =>
        admitStagedQueueIngressFoundation(
          db,
          {
            ...admission,
            scope: orderedScope,
            attemptId: "attempt-" + p.id,
            commandId: "command-" + p.id,
            userMessageId: p.id,
            payloadHash: r.digest,
            expectedRevision,
          },
          allowed,
          {
            message: {
              id: p.id,
              role: "user",
              parts: [{ type: "text", text: p.text }],
            },
            modelId: p.modelId ?? null,
            reasoningEffort: p.reasoningEffort ?? null,
            generation: r.generation,
          },
        );
      expect(await orderedAdmit(op2, or2, 0)).toMatchObject({
        outcome: "conflict",
        revision: 0,
      });
      const duplicate = await Promise.all([
        orderedAdmit(op1, or1, 0),
        orderedAdmit(op1, or1, 0),
      ]);
      expect(duplicate.map((x) => x.outcome).sort()).toEqual([
        "accepted",
        "receipt",
      ]);
      expect(await orderedAdmit(op2, or2, 1)).toMatchObject({
        outcome: "blocked",
        revision: 1,
      });
      expect(
        await applyIngressFoundation(
          db,
          {
            type: "stop",
            scope: orderedScope,
            attemptId: "attempt-" + op1.id,
            expectedRevision: 1,
          },
          allowed,
        ),
      ).toMatchObject({ outcome: "cancelled", revision: 2 });
      expect(await orderedAdmit(op2, or2, 2)).toMatchObject({
        outcome: "accepted",
        revision: 3,
      });
      expect(await orderedAdmit(op1, or1, 0)).toMatchObject({
        outcome: "receipt",
        revision: 3,
      });
      // Genuine V1 materialization with its still-existing row cannot be
      // recertified just by passing its current body to staged admission.
      const older = await makeScope("v1-admission");
      const oldPrompt = prompt("v1-admission-prompt");
      await add(older, oldPrompt);
      expect(
        (await dequeue(older.chatId, { ...older, kind: "interactive" }))
          .dequeued?.message.id,
      ).toBe(oldPrompt.id);
      expect(
        await admitStagedQueueIngressFoundation(
          db,
          {
            ...admission,
            scope: {
              chatId: older.chatId,
              sessionId: older.sessionId,
              tenantId: older.userId,
              ownershipEpoch: older.ownershipEpoch,
            },
            userMessageId: oldPrompt.id,
          },
          allowed,
          {
            ...origin,
            message: {
              id: oldPrompt.id,
              role: "user",
              parts: [{ type: "text", text: oldPrompt.text }],
            },
            generation: "2",
          },
        ),
      ).toMatchObject({ outcome: "conflict", revision: 0 });
      // Preparation is still a staged ledger-only proof, not a dispatcher.
      const createPreparation = async (suffix: string) => {
        const fixture = await makeScope("queue-prepare-" + suffix);
        const qp = prompt("queue-prepare-prompt-" + suffix);
        await add(fixture, qp);
        const receipt = (await run(fixture, qp.id))
          .stagedMaterializationReceipt!;
        const ownerScope = {
          chatId: fixture.chatId,
          sessionId: fixture.sessionId,
          tenantId: fixture.userId,
          ownershipEpoch: fixture.ownershipEpoch,
        };
        const attemptId = "prepare-attempt-" + suffix,
          commandId = "prepare-command-" + suffix;
        const witness = {
          message: {
            id: qp.id,
            role: "user" as const,
            parts: [{ type: "text" as const, text: qp.text }],
          },
          modelId: qp.modelId ?? null,
          reasoningEffort: qp.reasoningEffort ?? null,
          generation: receipt.generation,
          commandId,
          payloadHash: receipt.digest,
        };
        expect(
          await admitStagedQueueIngressFoundation(
            db,
            {
              type: "admit",
              scope: ownerScope,
              expectedRevision: 0,
              commandId,
              attemptId,
              userMessageId: qp.id,
              mode: "new",
              payloadHash: receipt.digest,
            },
            allowed,
            witness,
          ),
        ).toMatchObject({ outcome: "accepted", revision: 1 });
        return {
          fixture,
          qp,
          receipt,
          witness,
          command: {
            type: "prepare" as const,
            scope: ownerScope,
            attemptId,
            expectedRevision: 1,
          },
        };
      };
      const preparedFixture = await createPreparation("first");
      const {
        fixture: pf,
        qp: pp,
        receipt: pr,
        witness: pw,
        command: pc,
      } = preparedFixture;
      const prepare = (c = pc, w = pw) =>
        prepareStagedQueueIngressFoundation(db, c, allowed, w);
      const prepareLedger = async () =>
        (
          await observer`
        select h.revision::text as revision,a.status,a.prepared,a.reservation_id,a.run_id,a.gate_id,a.payload_hash
        from chat_ingress_attempt_heads h join chat_ingress_attempts a on a.chat_id=h.chat_id
        where h.chat_id=${pf.chatId}`
        )[0];
      expect(await prepare({ ...pc, expectedRevision: 0 })).toMatchObject({
        outcome: "stale",
        revision: 1,
      });
      expect(
        await prepare({
          ...pc,
          scope: { ...pc.scope, ownershipEpoch: crypto.randomUUID() },
        }),
      ).toMatchObject({ outcome: "not_found" });
      expect(
        await prepare({ ...pc, attemptId: "wrong-attempt" }),
      ).toMatchObject({ outcome: "not_found", revision: 1 });
      expect(
        await prepare(pc, { ...pw, commandId: "wrong-command" }),
      ).toMatchObject({ outcome: "conflict", revision: 1 });
      expect(
        await prepare(pc, { ...pw, payloadHash: "b".repeat(64) }),
      ).toMatchObject({ outcome: "conflict", revision: 1 });
      expect(await prepare(pc, { ...pw, generation: "99" })).toMatchObject({
        outcome: "conflict",
        revision: 1,
      });
      expect(
        await prepare(pc, { ...pw, modelId: "wrong-model" }),
      ).toMatchObject({ outcome: "conflict", revision: 1 });
      expect(
        await prepare(pc, { ...pw, reasoningEffort: "wrong-effort" }),
      ).toMatchObject({ outcome: "conflict", revision: 1 });
      expect(
        await prepare(pc, {
          ...pw,
          message: { ...pw.message, id: "wrong-message" },
        }),
      ).toMatchObject({ outcome: "conflict", revision: 1 });
      expect(
        await prepare(pc, {
          ...pw,
          message: {
            ...pw.message,
            parts: [{ type: "text", text: "wrong text" }],
          },
        }),
      ).toMatchObject({ outcome: "conflict", revision: 1 });
      expect(
        await prepareStagedQueueIngressFoundation(
          db,
          pc,
          { ...allowed, allowed: false },
          pw,
        ),
      ).toMatchObject({ outcome: "blocked", revision: 1 });
      expect(await applyIngressFoundation(db, pc, allowed)).toMatchObject({
        outcome: "conflict",
        revision: 1,
      });
      await observer`update sessions set status='archived' where id=${pf.sessionId}`;
      expect(await prepare()).toMatchObject({
        outcome: "blocked",
        revision: 1,
      });
      await observer`update sessions set status='completed' where id=${pf.sessionId}`;
      await observer`update chats set status='running' where id=${pf.chatId}`;
      expect(await prepare()).toMatchObject({
        outcome: "blocked",
        revision: 1,
      });
      await observer`update chats set status='idle' where id=${pf.chatId}`;
      await observer`update chats set queued_prompts=${JSON.stringify([pp])}::jsonb where id=${pf.chatId}`;
      expect(await prepare()).toMatchObject({
        outcome: "conflict",
        revision: 1,
      });
      await observer`update chats set queued_prompts='[]'::jsonb where id=${pf.chatId}`;
      await lockWriter.begin(async (tx) => {
        await tx`select id from chat_messages where id=${pp.id} for update`;
        await expect(prepare()).rejects.toMatchObject({
          cause: { code: "55P03" },
        });
      });
      expect(await prepareLedger()).toMatchObject({
        revision: "1",
        status: "pending",
        prepared: false,
        reservation_id: null,
        run_id: null,
        gate_id: null,
        payload_hash: pr.digest,
      });
      // Real DB commit, then the caller loses the prepare acknowledgement.
      loseCommitAcknowledgement = true;
      await expect(
        prepareStagedQueueIngressFoundation(dequeueDb, pc, allowed, pw),
      ).rejects.toThrow("fixture materialization commit acknowledgement lost");
      expect(await prepareLedger()).toMatchObject({
        revision: "2",
        status: "prepared",
        prepared: true,
        reservation_id: null,
        run_id: null,
        gate_id: null,
        payload_hash: pr.digest,
      });
      expect(await prepare()).toMatchObject({
        outcome: "receipt",
        revision: 2,
        attemptId: pc.attemptId,
      });
      await observer`update chats set status='running' where id=${pf.chatId}`;
      expect(await prepare()).toMatchObject({ outcome: "stale", revision: 2 });
      await observer`update chats set status='idle' where id=${pf.chatId}`;
      expect(await prepare({ ...pc, expectedRevision: 2 })).toMatchObject({
        outcome: "blocked",
        revision: 2,
      });
      expect(await prepare(pc, { ...pw, generation: "99" })).toMatchObject({
        outcome: "conflict",
        revision: 2,
      });
      expect(
        await prepareStagedQueueIngressFoundation(
          db,
          pc,
          { ...allowed, allowed: false },
          pw,
        ),
      ).toMatchObject({ outcome: "blocked", revision: 2 });
      // A syntactically valid release pin is not a serving-controller
      // attestation. The existing direct reserve must STILL refuse it.
      const pinnedRelease = deriveIngressReleaseWitness({
        scope: pc.scope,
        attemptId: pc.attemptId,
        commandId: pw.commandId,
        userMessageId: pp.id,
        payloadHash: pw.payloadHash,
        mode: "new",
        releaseSha: "b".repeat(40),
        deploymentId: "entry-" + "b".repeat(40),
      })!;
      expect(pinnedRelease).not.toBeNull();
      expect(
        await applyIngressFoundation(
          db,
          {
            type: "reserve_dispatch",
            scope: pc.scope,
            attemptId: pc.attemptId,
            expectedRevision: 2,
            reservationId: pinnedRelease.reservationId,
          },
          allowed,
          pinnedRelease,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 2 });
      expect(
        await applyIngressFoundation(
          db,
          {
            type: "reserve_dispatch",
            scope: pc.scope,
            attemptId: pc.attemptId,
            expectedRevision: 2,
            reservationId: "unverified",
          },
          allowed,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 2 });
      expect(await prepareLedger()).toMatchObject({
        revision: "2",
        status: "prepared",
        prepared: true,
        reservation_id: null,
        run_id: null,
        gate_id: null,
      });
      const [priorPreparedRow] =
        await observer`select parts,metadata from chat_messages where id=${pp.id}`;
      await observer`delete from chat_messages where id=${pp.id}`;
      await observer`insert into chat_messages(id,chat_id,role,parts,metadata) values (${pp.id},${pf.chatId},'user',${JSON.stringify(priorPreparedRow!.parts)}::jsonb,${JSON.stringify(priorPreparedRow!.metadata)}::jsonb)`;
      expect(await prepare()).toMatchObject({
        outcome: "conflict",
        revision: 2,
      });
      expect(
        await applyIngressFoundation(
          db,
          {
            type: "stop",
            scope: pc.scope,
            attemptId: pc.attemptId,
            expectedRevision: 2,
          },
          allowed,
        ),
      ).toMatchObject({ outcome: "cancelled", revision: 3 });
      expect(await prepare()).toMatchObject({
        outcome: "conflict",
        revision: 3,
      });
      // A duplicate concurrent preparation has at most one state change.
      const racedPrepare = await createPreparation("race");
      const prepResults = await Promise.all(
        [1, 2].map(() =>
          prepareStagedQueueIngressFoundation(
            db,
            racedPrepare.command,
            allowed,
            racedPrepare.witness,
          ),
        ),
      );
      expect(prepResults.map((x) => x.outcome).sort()).toEqual([
        "prepared",
        "receipt",
      ]);
      expect(
        (
          await observer`select revision::text as revision from chat_ingress_attempt_heads where chat_id=${racedPrepare.fixture.chatId}`
        )[0],
      ).toEqual({ revision: "2" });
      // Mutate caller data at the first transaction await. A wrong original
      // witness cannot be swapped for the valid body and a correct original
      // remains bound even if its nested parts/scalars change.
      const mutPreparing = await createPreparation("mutation");
      const wrongPreparing = {
        ...mutPreparing.witness,
        message: {
          ...mutPreparing.witness.message,
          parts: [{ type: "text" as const, text: "wrong" }],
        },
      };
      expect(
        await prepareStagedQueueIngressFoundation(
          afterCall(() => {
            wrongPreparing.message.parts[0]!.text = mutPreparing.qp.text;
          }),
          mutPreparing.command,
          allowed,
          wrongPreparing,
        ),
      ).toMatchObject({ outcome: "conflict", revision: 1 });
      const validPreparing = structuredClone(mutPreparing.witness);
      const mutablePreparingCommand = structuredClone(mutPreparing.command);
      const mutablePreparingProof = { ...allowed };
      expect(
        await prepareStagedQueueIngressFoundation(
          afterCall(() => {
            mutablePreparingCommand.scope.chatId = "wrong-chat";
            validPreparing.message.parts[0]!.text = "wrong text";
            validPreparing.commandId = "wrong command";
            validPreparing.payloadHash = "b".repeat(64);
            mutablePreparingProof.allowed = false;
          }),
          mutablePreparingCommand,
          mutablePreparingProof,
          validPreparing,
        ),
      ).toMatchObject({ outcome: "prepared", revision: 2 });

      // A rollback can reallocate an uncommitted number; committed generations
      // are monotonic and never reissued as a new receipt for the same ID.
    } finally {
      if (pilot === undefined)
        delete process.env.ENTRY_CONTINUITY_SHADOW_USER_ID;
      else process.env.ENTRY_CONTINUITY_SHADOW_USER_ID = pilot;
      await writerSql?.end();
      await migrationSql?.end();
      await sql?.end();
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end();
    }
  },
  30_000,
);
