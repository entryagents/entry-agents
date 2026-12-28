import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

// Explicit local fixture only; never use POSTGRES_URL or a remote database.
const port = Number(process.env.ARCHIVED_BOXD_TEST_PORT);
test.skipIf(!Number.isInteger(port) || port < 1 || port > 65535)(
  "retained Boxd metadata count includes legacy snapshots, archived lifecycle and aliases without re-kick candidates",
  async () => {
    const name = "archived_boxd_" + crypto.randomUUID().replaceAll("-", "");
    const opts = {
      host: "127.0.0.1",
      port,
      user: "postgres",
      max: 1,
      connect_timeout: 3,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    const client = postgres({ ...opts, database: name, onnotice: () => {} });
    let created = false;
    try {
      await admin`create database ${admin(name)}`;
      created = true;
      const dir = join(import.meta.dirname, "migrations");
      for (const file of (await readdir(dir))
        .filter((n) => /^\d{4}_.*\.sql$/.test(n))
        .sort()) {
        const migration = await readFile(join(dir, file), "utf8");
        for (const stmt of migration.split("--> statement-breakpoint")) {
          if (stmt.trim()) await client.unsafe(stmt);
        }
      }
      await client`insert into users(id,username) values ('u','fixture')`;
      // Five archived managed chats reproduce the old selector's omission.
      // No real provider identifiers or snapshot bytes are used.
      await client`insert into sessions(id,user_id,title,status,kind,sandbox_state,snapshot_url,lifecycle_state,updated_at)
        select 'review-'||i, 'u','review','archived','pr_review',
          jsonb_build_object('type','boxd','machineId','fixture-'||i),
          'r2:legacy/'||i, 'active', timezone('UTC',now())-interval '1 hour'
        from generate_series(1,5) i`;
      const original = await client`select count(*)::int as n from sessions
        where status='archived' and snapshot_url is null and sandbox_state is not null
        and lifecycle_state <> 'archived' and updated_at < now()-interval '5 minutes'`;
      expect(original[0]?.n).toBe(0);
      const db = drizzle(client, { schema });
      mock.module("@/lib/db/client", () => ({ db }));
      const { getRetainedArchivedBoxdMachineCount, getStuckArchivedSessions } =
        await import("./sessions");
      expect(await getRetainedArchivedBoxdMachineCount()).toBe(5);
      expect(await getStuckArchivedSessions()).toEqual([]);

      // Extra cases: actual archived lifecycle, duplicate alias, active
      // alias referencing an archived handle, active-only machine, name-only
      // unknown ID, malformed ID, blank ID and legacy non-Boxd finalization.
      await client`insert into sessions(id,user_id,title,status,sandbox_state,snapshot_url,lifecycle_state,updated_at) values
        ('archived-state','u','archived','archived','{"type":"boxd","machineId":"fixture-6"}',null,'archived',timezone('UTC',now())-interval '1 hour'),
        ('boxd-no-snapshot','u','archived','archived','{"type":"boxd","machineId":"fixture-7"}',null,'active',timezone('UTC',now())-interval '1 hour'),
        ('alias-archived','u','alias','archived','{"type":"boxd","machineId":"fixture-1"}',null,'active',timezone('UTC',now())-interval '1 hour'),
        ('alias-running','u','alias','running','{"type":"boxd","machineId":"fixture-1"}',null,'active',timezone('UTC',now())-interval '1 hour'),
        ('running-only','u','active','running','{"type":"boxd","machineId":"fixture-active-only"}',null,'active',timezone('UTC',now())-interval '1 hour'),
        ('name-only','u','name','archived','{"type":"boxd","machineName":"fixture-name"}',null,'active',timezone('UTC',now())-interval '1 hour'),
        ('bad-id','u','invalid','archived','{"type":"boxd","machineId":123}',null,'active',timezone('UTC',now())-interval '1 hour'),
        ('empty-id','u','empty','archived','{"type":"boxd","machineId":"   "}',null,'active',timezone('UTC',now())-interval '1 hour'),
        ('legacy-eligible','u','legacy','archived','{"type":"modal","sandboxId":"fixture-legacy"}',null,'active',timezone('UTC',now())-interval '1 hour'),
        ('legacy-snapshot','u','legacy','archived','{"type":"modal","sandboxId":"fixture-legacy-snapshot"}','r2:legacy/old','active',timezone('UTC',now())-interval '1 hour'),
        ('legacy-complete','u','legacy','archived','{"type":"modal","sandboxId":"fixture-legacy-complete"}',null,'archived',timezone('UTC',now())-interval '1 hour'),
        ('legacy-fresh','u','legacy','archived','{"type":"modal","sandboxId":"fixture-legacy-fresh"}',null,'active',timezone('UTC',now()))`;
      expect(await getRetainedArchivedBoxdMachineCount()).toBe(7);
      // Legacy selector remains semantically intact, but only IDs cross the
      // DB boundary and no Boxd candidate reaches a re-kick.
      expect(await getStuckArchivedSessions()).toEqual([
        { id: "legacy-eligible" },
      ]);
      const retained =
        await client`select count(*)::int as n from sessions where sandbox_state->>'type'='boxd'`;
      expect(retained[0]?.n).toBe(13);
    } finally {
      await client.end();
      if (created) await admin`drop database ${admin(name)}`;
      await admin.end();
    }
  },
  30_000,
);
