import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

// Explicit local fixture only; never use POSTGRES_URL or a remote database.
const port = Number(process.env.OVERDUE_BOXD_TEST_PORT);
test.skipIf(!Number.isInteger(port) || port < 1 || port > 65535)(
  "overdue live Boxd references are diagnosed without releasing capacity or touching providers",
  async () => {
    const name = "overdue_boxd_" + crypto.randomUUID().replaceAll("-", "");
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
      const now = new Date("2026-12-31T14:00:00.000Z");
      await client`insert into users(id,username) values ('owner1','fixture1'),('owner2','fixture2')`;
      await client`insert into sessions(id,user_id,title,status,lifecycle_state,sandbox_state,hibernate_after)
        select 's'||i, case when i=20 then 'owner2' else 'owner1' end, 'fixture','running','active',
          jsonb_build_object('type','boxd','machineId','m'||i),timestamp '2026-12-31 13:00:00'
        from generate_series(1,20) g(i)`;
      await client`update sessions set sandbox_state='{"type":"boxd","machineId":"m1"}' where id='s2'`;
      await client`update sessions set status='archived' where id='s3'`;
      await client`update sessions set lifecycle_state='hibernated' where id='s4'`;
      await client`update sessions set sandbox_state='{"type":"boxd","machineId":123}' where id='s5'`;
      await client`update sessions set hibernate_after=timestamp '2026-12-31 15:00:00' where id='s6'`;
      await client`update sessions set hibernate_after=null where id='s7'`;
      await client`update sessions set lifecycle_run_id='worker' where id='s8'`;
      await client`update sessions set active_sandbox_command='{"cmdId":"work"}' where id='s9'`;
      await client`update sessions set sandbox_provisioning_run_id='provision' where id='s10'`;
      await client`insert into chats(id,session_id,title,status,active_stream_id) values
        ('c11','s11','fixture','running',null),
        ('c12','s12','fixture','queued',null),
        ('c13','s13','fixture','sleeping',null),
        ('c14','s14','fixture','resuming',null),
        ('c15','s15','fixture','cancelled','unknown-active-stream'),
        ('c1','s1','fixture','completed',null)`;
      await client`insert into sandbox_admissions(id,user_id,session_id,status,requested_vcpus,expires_at)
        values('a16','owner1','s16','waiting',1,timestamp '2026-12-31 15:00:00')`;
      await client`update sessions set sandbox_state='{"type":"boxd","machineId":" "}' where id='s17'`;
      await client`update sessions set sandbox_state='{"type":"vercel","machineId":"m18"}' where id='s18'`;

      const db = drizzle(client, { schema });
      mock.module("@/lib/db/client", () => ({ db }));
      const { getOverdueRetainedBoxdMachineCount: count } =
        await import("./sessions");
      const before =
        await client`select id,lifecycle_state,lifecycle_run_id,sandbox_state from sessions order by id`;
      expect(await count(undefined, now)).toBe(3);
      expect(await count("owner1", now)).toBe(2);
      expect(await count("owner2", now)).toBe(1);
      expect(await count("missing", now)).toBe(0);
      expect(await count(undefined, new Date("2026-12-31T12:59:59.999Z"))).toBe(
        0,
      );
      expect(await count(undefined, new Date("2026-12-31T13:00:00.000Z"))).toBe(
        3,
      );
      const after =
        await client`select id,lifecycle_state,lifecycle_run_id,sandbox_state from sessions order by id`;
      expect(Array.from(after)).toEqual(Array.from(before));
      await client`update sessions set lifecycle_run_id='cleanup' where id='s19'`;
      expect(await count("owner1", now)).toBe(1);
    } finally {
      await client.end();
      if (created) await admin`drop database ${admin(name)}`;
      await admin.end();
    }
  },
  30_000,
);
