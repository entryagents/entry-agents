import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { createWorld, migrateDatabase } from "@workflow/world-postgres";
import { setWorld } from "workflow/runtime";
import * as realSDK from "workflow/api";
import * as schema from "../db/schema";

const raw = process.env.QUEUE_CONTINUITY_TEST_PORT;
const port = raw && /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
test.skipIf(!(port > 0 && port <= 65535))(
  "real Boxd lifecycle claim and lost SDK start ACK preserve exact scope without provider dispatch",
  async () => {
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const appName = "entry_lifecycle_app_" + suffix;
    const worldName = "entry_lifecycle_world_" + suffix;
    const opts = {
      host: "127.0.0.1",
      port,
      user: process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres",
      max: 6,
      connect_timeout: 3,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    const clients: ReturnType<typeof postgres>[] = [];
    const made: string[] = [];
    let world: ReturnType<typeof createWorld> | undefined;
    try {
      for (const db of [appName, worldName]) {
        await admin`create database ${admin(db)}`;
        made.push(db);
      }
      const app = postgres({ ...opts, database: appName }),
        observe = postgres({ ...opts, database: appName }),
        vendor = postgres({ ...opts, database: worldName });
      clients.push(app, observe, vendor);
      const dir = join(import.meta.dirname, "../db/migrations");
      for (const file of (await readdir(dir))
        .filter((n) => /^\d{4}_.*\.sql$/.test(n))
        .sort())
        for (const stmt of (await readFile(join(dir, file), "utf8")).split(
          "--> statement-breakpoint",
        ))
          if (stmt.trim()) await observe.unsafe(stmt);
      const url = `postgresql://${encodeURIComponent(opts.user)}@127.0.0.1:${port}/${worldName}`;
      expect((await migrateDatabase(url)).applied.length).toBe(39);
      world = createWorld({
        connectionString: url,
        deploymentId: `entry-${"a".repeat(40)}`,
        jobPrefix: "entry_lifecycle_fixture_",
        skipWorkers: true,
        queueConcurrency: 1,
        encryptionKeys: [
          { id: "fixture", from: 0, key: new Uint8Array(32).fill(7) },
        ],
      });
      await world.start();
      setWorld(world);
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db: drizzle(app, { schema }) }));
      let startCount = 0;
      let actualId: string | undefined;
      mock.module("@/lib/release-admission/start", () => ({
        startSandboxLifecycle: async (
          _workflow: unknown,
          args: unknown[],
          options: Record<string, unknown>,
        ) => {
          startCount++;
          const run = await realSDK.start(
            { workflowId: "workflow//fixture//lifecycle" },
            args,
            { ...options, world, runtime: "node" },
          );
          actualId = run.runId;
          throw new Error("synthetic SDK successful start ACK lost");
        },
      }));
      mock.module("@/app/workflows/sandbox-lifecycle", () => ({
        sandboxLifecycleWorkflow: {
          workflowId: "workflow//fixture//lifecycle",
        },
      }));
      const { runKickSandboxLifecycleWorkflow } =
        await import("./lifecycle-kick");
      const { claimSessionLifecycleRunId, clearSessionLifecycleRunIdIfOwned } =
        await import("../db/sessions");
      await observe`insert into users(id,username) values('owner','owner'),('other','other')`;
      const state = {
        type: "boxd",
        machineId: "fixture-machine",
        machineName: "fixture-name",
      };
      await observe`insert into sessions(id,user_id,title,status,sandbox_state,lifecycle_state,lifecycle_version,last_activity_at,hibernate_after) values('session','owner','fixture','completed',${observe.json(state)}::jsonb,'active',5,now()-interval '1 hour',now()-interval '30 minutes')`;
      const scope = {
        userId: "owner",
        machineId: "fixture-machine",
        lifecycleVersion: 5,
      };
      for (const wrong of [
        { ...scope, userId: "other" },
        { ...scope, machineId: "other" },
        { ...scope, lifecycleVersion: 4 },
      ])
        expect(
          await claimSessionLifecycleRunId("session", "wrong", wrong),
        ).toBe(false);
      const [initial] =
        await observe`select lifecycle_run_id from sessions where id='session'`;
      expect(initial.lifecycle_run_id).toBeNull();
      await runKickSandboxLifecycleWorkflow({
        sessionId: "session",
        reason: "status-check-overdue",
      });
      expect(startCount).toBe(0);
      await Promise.all(
        Array.from({ length: 15 }, () =>
          runKickSandboxLifecycleWorkflow({
            sessionId: "session",
            reason: "sandbox-created",
          }),
        ),
      );
      expect(startCount).toBe(1);
      expect(actualId).toBeTruthy();
      const [claimed] =
        await observe`select lifecycle_run_id,lifecycle_version from sessions where id='session'`;
      const lease = claimed.lifecycle_run_id;
      expect(lease).toStartWith("lifecycle-boxd-v2:");
      const hook = await realSDK.getHookByToken(lease);
      expect(hook.runId).toBe(actualId!);
      expect(await hook.metadata).toEqual({
        version: 1,
        sessionId: "session",
        reason: "sandbox-created",
        lease,
        ...scope,
      });
      expect(await realSDK.getRun(actualId!).status).toBe("pending");
      expect(
        (await vendor`select count(*)::int n from workflow.workflow_runs`)[0].n,
      ).toBe(1);
      await runKickSandboxLifecycleWorkflow({
        sessionId: "session",
        reason: "turn-finished",
      });
      expect(startCount).toBe(1);
      expect(await clearSessionLifecycleRunIdIfOwned("session", "wrong")).toBe(
        false,
      );
      expect(
        (
          await observe`select lifecycle_run_id from sessions where id='session'`
        )[0].lifecycle_run_id,
      ).toBe(lease);
      expect(await clearSessionLifecycleRunIdIfOwned("session", lease)).toBe(
        true,
      );
      expect(
        (
          await observe`select lifecycle_run_id from sessions where id='session'`
        )[0].lifecycle_run_id,
      ).toBeNull();
    } finally {
      await world?.close?.();
      for (const c of clients) await c.end();
      for (const name of made) await admin`drop database ${admin(name)}`;
      await admin.end();
    }
  },
  30_000,
);
