import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

// Explicit local fixture only; never use POSTGRES_URL or a remote database.
const port = Number(process.env.DELETE_FENCE_TEST_PORT);
test.skipIf(!Number.isInteger(port) || port < 1 || port > 65535)(
  "stale lifecycle recovery and workspace lease cannot clear acknowledged delete-dispatch fence",
  async () => {
    const name = "delete_fence_" + crypto.randomUUID().replaceAll("-", "");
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
      await client`insert into sessions(id,user_id,title,status,sandbox_state,snapshot_url,snapshot_size_bytes,lifecycle_state,lifecycle_run_id)
        values ('fenced','u','fixture','running','{"type":"boxd","machineId":"fixture-1"}','r2:verified',42,'hibernating','verified-cleanup:delete:fixture'),
        ('normal','u','fixture','running','{"type":"boxd","machineId":"fixture-2"}',null,null,'active','lifecycle:old')`;
      const db = drizzle(client, { schema });
      mock.module("@/lib/db/client", () => ({ db }));
      const {
        updateSession,
        getSessionById,
        publishSnapshotRestoreIfUnchanged,
      } = await import("./sessions");
      const stale = await getSessionById("fenced");
      expect(stale).toBeDefined();
      expect(
        await updateSession("fenced", { lifecycleRunId: null }),
      ).toBeUndefined();
      expect(
        await updateSession("fenced", { lifecycleState: "active" }),
      ).toBeUndefined();
      expect(
        await updateSession("fenced", { sandboxState: null }),
      ).toBeUndefined();
      expect(
        await updateSession("fenced", { snapshotUrl: "r2:stale" }),
      ).toBeUndefined();
      expect(await updateSession("fenced", { title: "updated" })).toBeDefined();
      expect(
        await publishSnapshotRestoreIfUnchanged(stale!, {
          lifecycleState: "active",
          lifecycleVersion: stale!.lifecycleVersion + 1,
          sandboxState: { type: "boxd", machineId: "wrong-new" },
        }),
      ).toBeUndefined();
      // Existing non-destructive lifecycle lease remains eligible; compare
      // observable JS Date precision (DB microseconds are not carried by Date).
      await client`update sessions set snapshot_url='r2:same-key',snapshot_created_at='2026-12-30 10:00:00.123456',snapshot_size_bytes=42 where id='normal'`;
      const normal = (await getSessionById("normal", {
        omitCachedDiff: true,
      }))!;
      expect(normal.snapshotCreatedAt?.toISOString()).toBe(
        "2026-12-30T10:00:00.123Z",
      );
      const published = await publishSnapshotRestoreIfUnchanged(normal, {
        lifecycleVersion: normal.lifecycleVersion + 1,
        lifecycleState: "active",
      });
      expect(published?.lifecycleRunId).toBe("lifecycle:old");
      const observed = (await getSessionById("normal", {
        omitCachedDiff: true,
      }))!;
      await client`update sessions set snapshot_created_at='2026-12-30 10:00:00.124001' where id='normal'`;
      expect(
        await publishSnapshotRestoreIfUnchanged(observed, {
          lifecycleVersion: observed.lifecycleVersion + 1,
        }),
      ).toBeUndefined();
      const newer = (await getSessionById("normal", { omitCachedDiff: true }))!;
      await client`update sessions set snapshot_size_bytes=43 where id='normal'`;
      expect(
        await publishSnapshotRestoreIfUnchanged(newer, {
          lifecycleVersion: newer.lifecycleVersion + 1,
        }),
      ).toBeUndefined();
      expect(await getSessionById("normal")).toMatchObject({
        snapshotUrl: "r2:same-key",
        snapshotSizeBytes: 43,
        lifecycleRunId: "lifecycle:old",
      });

      const { acquireWorkspaceOperation, WorkspaceOperationBusyError } =
        await import("@/lib/sandbox/workspace-operation-lease");
      await expect(
        acquireWorkspaceOperation(stale!, "fixture-write"),
      ).rejects.toBeInstanceOf(WorkspaceOperationBusyError);
      const fenced = await getSessionById("fenced");
      expect(fenced?.lifecycleRunId).toBe("verified-cleanup:delete:fixture");
      expect(fenced?.lifecycleState).toBe("hibernating");
      expect(fenced?.sandboxState).toMatchObject({ machineId: "fixture-1" });
      expect(fenced?.snapshotUrl).toBe("r2:verified");
      expect(fenced?.activeSandboxCommand).toBeNull();
      expect(
        (await updateSession("normal", { lifecycleRunId: null }))
          ?.lifecycleRunId,
      ).toBeNull();
    } finally {
      await client.end();
      if (created) await admin`drop database ${admin(name)}`;
      await admin.end();
    }
  },
  30_000,
);
