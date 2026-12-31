import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

const port = Number(process.env.WORKSPACE_DEMAND_TEST_PORT);
test.skipIf(!Number.isInteger(port) || port < 1 || port > 65535)(
  "native PostgreSQL exact physical workspace activity grant fences stale owner, runs, generation and cleanup",
  async () => {
    const database = "entry_demand_" + crypto.randomUUID().replaceAll("-", "");
    const opts = {
      host: "127.0.0.1",
      port,
      user: "postgres",
      max: 1,
      connect_timeout: 3,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    const client = postgres({ ...opts, database, onnotice: () => {} });
    let created = false;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      const dir = join(import.meta.dirname, "migrations");
      for (const name of (await readdir(dir))
        .filter((n) => /^\d{4}_.*\.sql$/.test(n))
        .sort())
        for (const statement of (await readFile(join(dir, name), "utf8")).split(
          "--> statement-breakpoint",
        ))
          if (statement.trim()) await client.unsafe(statement);
      await client`insert into users(id,username) values ('owner','one'),('other','two')`;
      await client`insert into sessions(id,user_id,title,status,lifecycle_state,lifecycle_version,sandbox_state,last_activity_at)
        values ('target','owner','fixture','running','active',5,'{"type":"boxd","machineId":"machine","machineName":"name"}',timestamp '2000-01-01')`;
      await client`insert into chats(id,session_id,title,status,active_stream_id) values ('chat','target','fixture','running','run')`;
      const db = drizzle(client, { schema });
      mock.module("@/lib/db/client", () => ({ db }));
      const { touchVerifiedWorkspaceDemand: touch } =
        await import("./sessions");
      const params = {
        sessionId: "target",
        userId: "owner",
        chatId: "chat",
        workflowRunId: "run",
        machineId: "machine",
        machineName: "name",
        lifecycleVersion: 5,
      };
      const getStamp = async () =>
        (
          await client`select last_activity_at from sessions where id='target'`
        )[0]?.last_activity_at;
      const untouched = await getStamp();
      for (const change of [
        { userId: "other" },
        { chatId: "other" },
        { workflowRunId: "other" },
        { machineId: "other" },
        { machineName: "other" },
        { lifecycleVersion: 6 },
        { machineId: "" },
        { machineName: "" },
      ]) {
        expect(await touch({ ...params, ...change })).toBe(false);
        expect(await getStamp()).toEqual(untouched);
      }
      await client`update sessions set lifecycle_run_id='verified-cleanup:delete:fixture' where id='target'`;
      expect(await touch(params)).toBe(false);
      expect(await getStamp()).toEqual(untouched);
      await client`update sessions set lifecycle_run_id=null,lifecycle_state='hibernating' where id='target'`;
      expect(await touch(params)).toBe(false);
      expect(await getStamp()).toEqual(untouched);
      await client`update sessions set lifecycle_state='active' where id='target'`;
      await client`update chats set status='cancelled' where id='chat'`;
      expect(await touch(params)).toBe(false);
      expect(await getStamp()).toEqual(untouched);
      await client`update chats set status='running',active_stream_id='successor' where id='chat'`;
      expect(await touch(params)).toBe(false);
      expect(await getStamp()).toEqual(untouched);
      await client`update chats set active_stream_id='run' where id='chat'`;
      await client`update sessions set lifecycle_version=6 where id='target'`;
      expect(await touch(params)).toBe(false);
      expect(await getStamp()).toEqual(untouched);
      // ->> text equality alone would match numeric IDs/names against
      // their textual representation. Reject malformed JSON at the CAS.
      await client`update sessions set sandbox_state='{"type":"boxd","machineId":123,"machineName":"name"}' where id='target'`;
      expect(
        await touch({ ...params, machineId: "123", lifecycleVersion: 6 }),
      ).toBe(false);
      expect(await getStamp()).toEqual(untouched);
      await client`update sessions set sandbox_state='{"type":"boxd","machineId":"machine","machineName":123}' where id='target'`;
      expect(
        await touch({ ...params, machineName: "123", lifecycleVersion: 6 }),
      ).toBe(false);
      expect(await getStamp()).toEqual(untouched);
      await client`update sessions set sandbox_state='{"type":"boxd","machineId":"machine","machineName":"name"}' where id='target'`;
      expect(await touch({ ...params, lifecycleVersion: 6 })).toBe(true);
      expect(await getStamp()).not.toEqual(untouched);
    } finally {
      await client.end();
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end();
    }
  },
  30_000,
);
