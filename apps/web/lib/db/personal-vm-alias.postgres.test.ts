import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

const raw = process.env.PERSONAL_VM_TEST_PORT;
const port = raw && /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
test.skipIf(!(port > 0 && port <= 65535))(
  "real PostgreSQL serializes lower-tier alias publication without new VMs, billing, or destructive cleanup",
  async () => {
    const name = "personal_vm_" + crypto.randomUUID().replaceAll("-", "");
    const opts = {
      host: "127.0.0.1",
      port,
      user: "postgres",
      max: 10,
      connect_timeout: 3,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    const app = postgres({ ...opts, database: name });
    let created = false;
    try {
      await admin`create database ${admin(name)}`;
      created = true;
      const dir = join(import.meta.dirname, "migrations");
      for (const file of (await readdir(dir))
        .filter((n) => /^\d{4}_.*\.sql$/.test(n))
        .sort()) {
        for (const stmt of (await readFile(join(dir, file), "utf8")).split(
          "--> statement-breakpoint",
        ))
          if (stmt.trim()) await app.unsafe(stmt);
      }
      await app`insert into users(id,username,plan) values ('owner','fixture','free'),('other','other','free')`;
      await app`insert into projects(id,user_id,name) values ('A','owner','A'),('B','owner','B')`;
      const state = {
        type: "boxd" as const,
        machineId: "personal",
        machineName: "personal-name",
        allocatedVcpus: 1,
      };
      await app`insert into sessions(id,user_id,title,status,lifecycle_state,project_id,sandbox_state) values
        ('source','owner','fixture','completed','active','A',${app.json(state)}::jsonb),
        ('other','other','fixture','completed','active',null,${app.json({ ...state, machineId: "foreign", machineName: "other-name" })}::jsonb),
        ('B','owner','fixture','completed','active','B',null),
        ('late','owner','fixture','completed','active','A',null)`;
      for (let i = 0; i < 8; i++)
        await app`insert into sessions(id,user_id,title,status,lifecycle_state,project_id) values (${`A-${i}`},'owner','fixture','completed','active','A')`;
      await app`insert into chats(id,session_id,title,status,active_stream_id) values ('active-chat','source','fixture','running','fixture-run')`;
      const db = drizzle(app, { schema });
      mock.module("./client", () => ({ db }));
      const {
        preflightExistingSandboxAlias,
        publishExistingSandbox,
        sandboxWorkspacePublicationFence,
      } = await import("./sandbox-admissions");
      const fence = async (id: string) => {
        const [row] = await db
          .select()
          .from(schema.sessions)
          .where(eq(schema.sessions.id, id));
        return sandboxWorkspacePublicationFence(row);
      };
      const source = await fence("source");
      const data = { lifecycleVersion: 1, sandboxState: state };
      const initialCredits =
        await app`select count(*)::int n from credit_transactions`;
      const aliases = await Promise.all(
        Array.from({ length: 8 }, (_, i) => fence(`A-${i}`)),
      );
      expect(
        await preflightExistingSandboxAlias(await fence("B"), state, source),
      ).toBe(false);
      expect(
        (await app`select sandbox_state from sessions where id='B'`)[0]
          .sandbox_state,
      ).toBeNull();
      expect(
        (
          await Promise.all(
            aliases.map((target) =>
              preflightExistingSandboxAlias(target, state, source),
            ),
          )
        ).every(Boolean),
      ).toBe(true);
      const result = await Promise.all(
        aliases.map((target) => publishExistingSandbox(target, data, source)),
      );
      expect(result.every(Boolean)).toBe(true);
      expect(
        await publishExistingSandbox(await fence("B"), data, source),
      ).toBeUndefined();
      expect(
        (
          await app`select count(distinct sandbox_state->>'machineId')::int as handles from sessions where user_id='owner' and sandbox_state is not null`
        )[0].handles,
      ).toBe(1);
      expect(
        (await app`select status from chats where id='active-chat'`)[0].status,
      ).toBe("running");
      for (const conflict of [
        { ...state, machineName: "other-name" },
        { ...state, machineId: "other-id" },
      ]) {
        await app`update sessions set sandbox_state = ${JSON.stringify(conflict)}::jsonb where id='other'`;
        expect(
          await publishExistingSandbox(await fence("late"), data, source),
        ).toBeUndefined();
      }
      await app`update sessions set sandbox_state = ${JSON.stringify({ ...state, machineId: "foreign", machineName: "other-name" })}::jsonb where id='other'`;
      await app`update sessions set sandbox_state=${JSON.stringify({ ...state, sandboxId: "foreign" })}::jsonb where id='A-0'`;
      expect(
        await preflightExistingSandboxAlias(await fence("late"), state, source),
      ).toBe(false);
      await app`update sessions set sandbox_state=${JSON.stringify(state)}::jsonb where id='A-0'`;
      expect(
        await preflightExistingSandboxAlias(await fence("late"), state, source),
      ).toBeTruthy();
      await app`insert into sandbox_admissions(id,user_id,session_id,status,requested_vcpus,expires_at) values ('waiting','owner','late','waiting',1,now()+interval '1 hour')`;
      expect(
        await preflightExistingSandboxAlias(
          await fence("late"),
          state,
          source,
          "waiting",
        ),
      ).toBeTruthy();
      expect(
        await preflightExistingSandboxAlias(
          await fence("late"),
          state,
          source,
          "different",
        ),
      ).toBe(false);
      expect(
        await preflightExistingSandboxAlias(await fence("late"), state, source),
      ).toBe(false);
      expect(
        (await app`select status from sandbox_admissions where id='waiting'`)[0]
          .status,
      ).toBe("waiting");
      await app`delete from sandbox_admissions where id='waiting'`;
      // In-flight allocation (even if no physical identity yet) is not proof of free capacity.
      await app`insert into sandbox_admissions(id,user_id,session_id,status,requested_vcpus,expires_at) values ('unknown','owner','B','uncertain',1,now() - interval '1 day')`;
      expect(
        await publishExistingSandbox(await fence("late"), data, source),
      ).toBeUndefined();
      expect(
        (await app`select status from sandbox_admissions where id='unknown'`)[0]
          .status,
      ).toBe("uncertain");
      // Test data, not a production reconciliation.
      await app`delete from sandbox_admissions where id='unknown'`;
      await app`update sessions set lifecycle_run_id='verified-cleanup:delete:fixture' where id='A-0'`;
      expect(
        await publishExistingSandbox(await fence("late"), data, source),
      ).toBeUndefined();
      expect(
        (await app`select lifecycle_run_id from sessions where id='A-0'`)[0]
          .lifecycle_run_id,
      ).toBe("verified-cleanup:delete:fixture");
      expect(
        (await app`select count(*)::int n from credit_transactions`)[0].n,
      ).toBe(initialCredits[0].n);
      expect(
        (await app`select count(*)::int n from sandbox_admissions`)[0].n,
      ).toBe(0);
    } finally {
      await app.end();
      if (created) await admin`drop database ${admin(name)}`;
      await admin.end();
    }
  },
  30_000,
);
