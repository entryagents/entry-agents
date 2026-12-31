import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@/lib/db/schema";

const port = Number(process.env.ENTRY_LEGACY_DELETED_TEST_PORT);
test.skipIf(!Number.isInteger(port) || port < 1 || port > 65535)(
  "real PostgreSQL exact legacy deletion reference settlement preserves backups and rechecks after provider observation",
  async () => {
    const sql = postgres({
      host: "127.0.0.1",
      port,
      username: "fixture",
      password: "fixture-local-only",
      database: "postgres",
      max: 6,
      connect_timeout: 3,
      onnotice: () => {},
    });
    const db = drizzle(sql, { schema });
    mock.module("@/lib/db/client", () => ({ db }));
    const realSandbox = await import("@entry-agents/sandbox");
    let providerPositive = true;
    let duringProof: (() => Promise<void>) | undefined;
    const confirm = mock(async () => {
      await duringProof?.();
      return providerPositive;
    });
    mock.module("@entry-agents/sandbox", () => ({
      ...realSandbox,
      confirmLegacyDeletedBoxdReference: confirm,
      connectSandbox: async () => {
        throw new Error("provider allocation prohibited");
      },
    }));
    const savedHost = process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
    process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = "protected-host";
    try {
      const dir = join(import.meta.dirname, "../db/migrations");
      for (const file of (await readdir(dir))
        .filter((n) => /^\d{4}_.*\.sql$/.test(n))
        .sort())
        for (const stmt of (await readFile(join(dir, file), "utf8")).split(
          "--> statement-breakpoint",
        ))
          if (stmt.trim()) await sql.unsafe(stmt);
      await sql`insert into users(id,username) values ('owner','legacy-fixture'),('other','legacy-foreign')`;
      const insert = async (
        id: string,
        machine: string,
        owner = "owner",
        withBackup = true,
      ) => {
        const state = JSON.stringify({
          type: "boxd",
          machineId: machine,
          machineName: `entry-${machine}`,
        });
        await sql`insert into sessions(id,user_id,title,status,sandbox_state,lifecycle_state,lifecycle_version,created_at,updated_at,last_activity_at,snapshot_url,snapshot_size_bytes,snapshot_created_at) values (${id},${owner},'fixture','completed',${state}::jsonb,'active',3,now()-interval '2 days',now()-interval '2 days',now()-interval '2 days',${withBackup ? "r2:fixture-archive" : null},${withBackup ? 42 : null},${withBackup ? new Date(Date.now() - 86400_000).toISOString() : null})`;
      };
      const { settleLegacyDeletedReference } =
        await import("./legacy-deleted-reference");
      const request = (id: string, vm: string) => ({
        sessionId: id,
        kind: "legacy-deleted-reference" as const,
        userId: "owner",
        machineId: vm,
        machineName: `entry-${vm}`,
        lifecycleVersion: 3,
      });
      const state = async (id: string) =>
        (
          await sql`select sandbox_state,lifecycle_version,snapshot_url,snapshot_size_bytes,lifecycle_state,updated_at from sessions where id=${id}`
        )[0]!;
      await insert("one", "one-vm");
      await insert("alias", "one-vm", "owner", false);
      const originalUpdatedAt = new Date(
        (await state("one")).updated_at,
      ).getTime();
      expect(await settleLegacyDeletedReference(request("one", "one-vm"))).toBe(
        true,
      );
      expect(await state("one")).toMatchObject({
        sandbox_state: { type: "boxd" },
        lifecycle_version: 4,
        snapshot_url: "r2:fixture-archive",
        snapshot_size_bytes: 42,
        lifecycle_state: "hibernated",
      });
      expect(await state("alias")).toMatchObject({
        sandbox_state: { type: "boxd" },
        lifecycle_version: 4,
        snapshot_url: null,
        snapshot_size_bytes: null,
      });
      expect(
        new Date((await state("one")).updated_at).getTime(),
      ).toBeGreaterThan(originalUpdatedAt);
      await insert("concurrent", "concurrent-vm");
      const concurrent = request("concurrent", "concurrent-vm");
      const concurrentResult = await Promise.all([
        settleLegacyDeletedReference(concurrent),
        settleLegacyDeletedReference(concurrent),
      ]);
      expect(concurrentResult.filter(Boolean)).toHaveLength(1);
      expect((await state("concurrent")).lifecycle_version).toBe(4);
      await insert("negative", "negative-vm");
      providerPositive = false;
      expect(
        await settleLegacyDeletedReference(request("negative", "negative-vm")),
      ).toBe(false);
      expect((await state("negative")).sandbox_state).toMatchObject({
        machineId: "negative-vm",
      });
      providerPositive = true;
      await insert("raced", "raced-vm");
      duringProof = async () => {
        await sql`update sessions set lifecycle_version=4 where id='raced'`;
      };
      expect(
        await settleLegacyDeletedReference(request("raced", "raced-vm")),
      ).toBe(false);
      expect((await state("raced")).sandbox_state).toMatchObject({
        machineId: "raced-vm",
      });
      duringProof = undefined;
      await insert("chat", "chat-vm");
      duringProof = async () => {
        await sql`insert into chats(id,session_id,title,status,active_stream_id) values ('active-chat','chat','fixture','running','run')`;
      };
      expect(
        await settleLegacyDeletedReference(request("chat", "chat-vm")),
      ).toBe(false);
      expect((await state("chat")).sandbox_state).toMatchObject({
        machineId: "chat-vm",
      });
      duringProof = undefined;
      await insert("stale-running", "stale-running-vm");
      await sql`update sessions set status='running',lifecycle_state='hibernated',snapshot_size_bytes=null where id='stale-running'`;
      await sql`insert into chats(id,session_id,title,status,active_stream_id,last_settled_stream_id) values ('stale-terminal','stale-running','fixture','completed',null,'settled-run')`;
      expect(
        await settleLegacyDeletedReference(
          request("stale-running", "stale-running-vm"),
        ),
      ).toBe(true);
      expect(await state("stale-running")).toMatchObject({
        sandbox_state: { type: "boxd" },
        lifecycle_version: 4,
        snapshot_url: "r2:fixture-archive",
        snapshot_size_bytes: null,
        lifecycle_state: "hibernated",
      });
      await insert("raced-terminal", "raced-terminal-vm");
      await sql`update sessions set status='running',lifecycle_state='hibernated' where id='raced-terminal'`;
      await sql`insert into chats(id,session_id,title,status,active_stream_id,last_settled_stream_id) values ('raced-terminal-chat','raced-terminal','fixture','completed',null,'settled-run')`;
      duringProof = async () => {
        await sql`update chats set last_settled_stream_id='different-run' where id='raced-terminal-chat'`;
      };
      expect(
        await settleLegacyDeletedReference(
          request("raced-terminal", "raced-terminal-vm"),
        ),
      ).toBe(false);
      expect((await state("raced-terminal")).sandbox_state).toMatchObject({
        machineId: "raced-terminal-vm",
      });
      duringProof = undefined;
      await insert("cross", "cross-vm");
      await insert("foreign", "cross-vm", "other");
      const previousCalls = confirm.mock.calls.length;
      expect(
        await settleLegacyDeletedReference(request("cross", "cross-vm")),
      ).toBe(false);
      expect(confirm.mock.calls.length).toBe(previousCalls);
      expect((await state("cross")).sandbox_state).toMatchObject({
        machineId: "cross-vm",
      });
    } finally {
      if (savedHost === undefined)
        delete process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
      else process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = savedHost;
      await sql.end({ timeout: 1 });
    }
  },
);
