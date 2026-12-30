import { expect, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { DrizzleClient } from "./client-impl";
import {
  prepareScheduledOccurrence,
  SCHEDULED_OCCURRENCE_RUNTIME_ENABLED,
} from "./scheduled-occurrence-foundation";
import * as schema from "./schema";

const port = Number(process.env.SCHEDULED_OCCURRENCE_FIXTURE_PORT);
const usablePort = Number.isInteger(port) && port > 0 && port <= 65535;
const scheduler = "wrun_01J00000000000000000000000";
const deployment = "entry-" + "a".repeat(40);
test.skipIf(!usablePort)(
  "real postgres: dormant scheduled occurrence atomic prepare, races and recovery",
  async () => {
    // Dedicated synthetic loopback DB only; no app/global DB settings read.
    const database = "entry_occ_" + crypto.randomUUID().replaceAll("-", "");
    const options = {
      host: "127.0.0.1",
      port,
      user: "fixture",
      connect_timeout: 2,
      max: 1,
    };
    const admin = postgres({ ...options, database: "postgres" });
    await admin`create database ${admin(database)}`;
    const observer = postgres({ ...options, database });
    let pool = postgres({ ...options, database, max: 12 });
    try {
      const migrationsDir = join(import.meta.dir, "migrations");
      for (const name of (await readdir(migrationsDir))
        .filter((n) => /^\d{4}_.*\.sql$/.test(n))
        .sort()) {
        for (const statement of (
          await readFile(join(migrationsDir, name), "utf8")
        ).split("--> statement-breakpoint"))
          if (statement.trim()) await observer.unsafe(statement);
      }
      expect(SCHEDULED_OCCURRENCE_RUNTIME_ENABLED).toBe(false);
      await observer`insert into users(id,username,plan,billing_cycle_anchor,credit_balance_cents) values ('owner','owner','builder_monthly',now() at time zone 'UTC',1000),('other','other','builder_monthly',now() at time zone 'UTC',1000),('free','free','free',now() at time zone 'UTC',1000)`;
      // Entry's Drizzle timestamp columns are UTC-naive. The raw postgres-js
      // observer normally binds JS Date as timestamptz, then PostgreSQL casts
      // it using its session timezone. Convert the fixture's explicit UTC ISO
      // instant instead; this must work even on a non-UTC PostgreSQL server.
      const due = new Date(Date.now() - 60_000);
      const future = new Date(Date.now() + 3600_000);
      const seed = async (
        id: string,
        owner = "owner",
        status = "active",
        at = due,
      ) => {
        await observer`insert into automations (id,user_id,name,prompt,schedule_type,schedule_config,model_id,status,scheduler_run_id,next_run_at) values (${id},${owner},'Fixture','Synthetic task','interval','{"intervalMinutes":60}','fixture-model',${status},${scheduler},${at.toISOString()}::timestamptz at time zone 'UTC')`;
      };
      for (const id of [
        "race",
        "rollback",
        "tampered",
        "deleted",
        "stale",
        "edited",
      ])
        await seed(id);
      await seed("paused", "owner", "paused");
      await seed("free", "free");
      await seed("future", "owner", "active", future);
      const scope = (automationId: string, ownerId = "owner") => ({
        automationId,
        ownerId,
        schedulerRunId: scheduler,
        deploymentId: deployment,
        scheduledAt: due,
      });
      let db = drizzle(pool, { schema });
      expect(
        (await prepareScheduledOccurrence(db, scope("race", "other"))).kind,
      ).toBe("held");
      expect((await prepareScheduledOccurrence(db, scope("paused"))).kind).toBe(
        "held",
      );
      expect(
        (await prepareScheduledOccurrence(db, scope("free", "free"))).kind,
      ).toBe("held");
      expect(
        (
          await prepareScheduledOccurrence(db, {
            ...scope("future"),
            scheduledAt: future,
          })
        ).kind,
      ).toBe("held");
      expect(
        (
          await prepareScheduledOccurrence(db, {
            ...scope("stale"),
            schedulerRunId: "wrun_01J00000000000000000000001",
          })
        ).kind,
      ).toBe("held");
      expect(
        (
          await prepareScheduledOccurrence(db, {
            ...scope("race"),
            deploymentId: "bad",
          })
        ).kind,
      ).toBe("held");
      const failAfterWrite: Pick<DrizzleClient, "transaction"> = {
        transaction: (callback, config) =>
          db.transaction(async (tx) => {
            await callback(tx);
            throw new Error("synthetic crash before commit");
          }, config),
      };
      await expect(
        prepareScheduledOccurrence(failAfterWrite, scope("rollback")),
      ).rejects.toThrow("synthetic crash");
      const [empty] =
        await observer`select (select count(*) from sessions)::int as s,(select count(*) from chats)::int as c,(select count(*) from chat_messages)::int as m,(select count(*) from automation_runs)::int as r,(select count(*) from scheduled_automation_occurrences)::int as o`;
      expect(empty).toMatchObject({ s: 0, c: 0, m: 0, r: 0, o: 0 });
      const [unadvanced] =
        await observer`select (extract(epoch from next_run_at) * 1000)::float8 as epoch from automations where id='rollback'`;
      expect(unadvanced?.epoch).toBe(due.getTime());
      const results = await Promise.all(
        Array.from({ length: 50 }, () =>
          prepareScheduledOccurrence(db, scope("race")),
        ),
      );
      expect(results.filter((r) => r.kind === "prepared")).toHaveLength(1);
      expect(results.filter((r) => r.kind === "existing")).toHaveLength(49);
      const winner = results.find((r) => r.kind === "prepared");
      if (!winner || winner.kind === "held") throw new Error("no winner");
      const id = winner.occurrence.id;
      expect(winner.occurrence.scheduledAt.getTime()).toBe(due.getTime());
      for (const r of results) {
        if (r.kind === "held") throw new Error("unexpected held");
        expect(r.occurrence.id).toBe(id);
      }
      const [persisted] =
        await observer`select o.id,(extract(epoch from o.proposed_next_at)*1000)::float8 as proposed_next_at,(extract(epoch from a.next_run_at)*1000)::float8 as next_run_at,m.role,m.parts,s.kind,c.status,r.workflow_run_id,r.trigger_type from scheduled_automation_occurrences o join automations a on a.id=o.automation_id join automation_runs r on r.id=o.automation_run_id join sessions s on s.id=o.session_id join chats c on c.id=o.chat_id join chat_messages m on m.id=o.user_message_id where o.id=${id}`;
      expect(persisted).toMatchObject({
        role: "user",
        kind: "automation",
        status: "queued",
        workflow_run_id: null,
        trigger_type: "scheduled",
      });
      expect(persisted?.next_run_at).toBe(persisted?.proposed_next_at);
      expect(persisted?.next_run_at).toBe(
        winner.occurrence.proposedNextAt.getTime(),
      );
      // The interval is one hour after DB clock, not the timezone offset
      // or original due time. Allow a bounded fixture execution interval.
      expect(persisted?.next_run_at).toBeGreaterThan(due.getTime() + 3_600_000);
      expect(persisted?.next_run_at).toBeLessThan(Date.now() + 3_601_000);
      expect(JSON.stringify(persisted?.parts)).toContain("Synthetic task");
      // Simulate caller loss of acknowledgement and a fresh client connection.
      await pool.end();
      pool = postgres({ ...options, database, max: 12 });
      db = drizzle(pool, { schema });
      const replay = await prepareScheduledOccurrence(db, scope("race"));
      expect(replay.kind).toBe("existing");
      const [counts] =
        await observer`select (select count(*) from sessions)::int as s,(select count(*) from chats)::int as c,(select count(*) from chat_messages)::int as m,(select count(*) from automation_runs)::int as r,(select count(*) from scheduled_automation_occurrences)::int as o`;
      expect(counts).toMatchObject({ s: 1, c: 1, m: 1, r: 1, o: 1 });
      await observer`update automations set next_run_at=${due.toISOString()}::timestamptz at time zone 'UTC' where id='race'`;
      expect((await prepareScheduledOccurrence(db, scope("race"))).kind).toBe(
        "existing",
      );
      await observer`update automations set next_run_at=${new Date(due.getTime() + 1000).toISOString()}::timestamptz at time zone 'UTC' where id='race'`;
      expect(
        (
          await prepareScheduledOccurrence(db, {
            ...scope("race"),
            scheduledAt: new Date(due.getTime() + 1000),
          })
        ).kind,
      ).toBe("held");
      for (const key of ["tampered", "deleted", "edited"])
        expect((await prepareScheduledOccurrence(db, scope(key))).kind).toBe(
          "prepared",
        );
      await observer`update chat_messages set parts='[]' where id=(select user_message_id from scheduled_automation_occurrences where automation_id='tampered')`;
      expect(
        (await prepareScheduledOccurrence(db, scope("tampered"))).kind,
      ).toBe("held");
      await observer`delete from chats where id=(select chat_id from scheduled_automation_occurrences where automation_id='deleted')`;
      expect(
        (await prepareScheduledOccurrence(db, scope("deleted"))).kind,
      ).toBe("held");
      const [deletion] =
        await observer`select chat_id,user_message_id from scheduled_automation_occurrences where automation_id='deleted'`;
      expect(deletion).toMatchObject({ chat_id: null, user_message_id: null });
      await observer`update automations set prompt='Edited' where id='edited'`;
      expect((await prepareScheduledOccurrence(db, scope("edited"))).kind).toBe(
        "held",
      );
      await observer`update users set plan='free' where id='owner'`;
      expect((await prepareScheduledOccurrence(db, scope("race"))).kind).toBe(
        "held",
      );
      const [billing] =
        await observer`select credit_balance_cents,(select count(*) from usage_events)::int as usage,(select count(*) from credit_transactions)::int as debits from users where id='owner'`;
      expect(billing).toMatchObject({
        credit_balance_cents: 1000,
        usage: 0,
        debits: 0,
      });
    } finally {
      await Promise.all([pool.end(), observer.end()]);
      await admin`drop database ${admin(database)}`;
      await admin.end();
    }
  },
  120_000,
);
