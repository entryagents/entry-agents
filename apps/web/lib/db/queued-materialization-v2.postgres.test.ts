import { expect, mock, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";
import { admitQueuedPrompt } from "./queue-continuity";
import {
  applyIngressFoundation,
  enrollIngressFoundation,
} from "./ingress-attempt-foundation";
import { readQueueMaterializationV2 } from "./queued-materialization-v2";
import type { QueuedPrompt } from "@/lib/chat/queue-mutations";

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
