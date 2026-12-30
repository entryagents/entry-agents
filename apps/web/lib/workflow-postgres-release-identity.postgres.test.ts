import { expect, test } from "bun:test";
import { createWorld, migrateDatabase } from "@workflow/world-postgres";
import postgres from "postgres";
import { start } from "workflow/api";
import { startConfiguredWorkflowWorker } from "./workflow-postgres-startup";

const raw = process.env.QUEUE_CONTINUITY_TEST_PORT;
const port = raw && /^\d{1,5}$/.test(raw) ? Number(raw) : 0;

test.skipIf(!(port > 0 && port <= 65535))(
  "exact release startup and actual SDK queue identity on disposable PostgreSQL",
  async () => {
    const database = `entry_release_fixture_${crypto.randomUUID().replaceAll("-", "")}`;
    const user = process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres";
    const opts = { host: "127.0.0.1", port, user, connect_timeout: 3 };
    const admin = postgres({ ...opts, database: "postgres" });
    const worlds: ReturnType<typeof createWorld>[] = [];
    let observer: ReturnType<typeof postgres> | undefined;
    let created = false;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      observer = postgres({ ...opts, database });
      const url = `postgresql://${encodeURIComponent(user)}:fixture@127.0.0.1:${port}/${database}`;
      expect((await migrateDatabase(url)).applied.length).toBe(39);
      const prefix = "entry_release_fixture_";
      const runs: Array<{ id: string; deployment: string }> = [];
      const key = Buffer.alloc(32, 7);
      let loads = 0;
      const loadFor = (deployment: string) => async () => {
        loads++;
        const world = createWorld({
          connectionString: url,
          deploymentId: deployment,
          jobPrefix: prefix,
          // This fixture never executes any queued job or product worker.
          skipWorkers: true,
          queueConcurrency: 1,
          encryptionKeys: [{ id: "fixture", from: 0, key }],
        });
        worlds.push(world);
        return world;
      };
      for (const sha of ["a".repeat(40), "b".repeat(40)]) {
        const deployment = `entry-${sha}`;
        const env = {
          NODE_ENV: "test" as const,
          ENTRY_WORKFLOW_BACKEND: "postgres",
          ENTRY_SELF_HOST_RELEASE_SHA: sha,
          NEXT_DEPLOYMENT_ID: deployment,
          WORKFLOW_TARGET_WORLD: "@workflow/world-postgres",
          POSTGRES_URL: "postgres://fixture:fixture@app.example.invalid/app",
          WORKFLOW_POSTGRES_URL: url,
          WORKFLOW_POSTGRES_DEPLOYMENT_ID: deployment,
          WORKFLOW_POSTGRES_JOB_PREFIX: prefix,
          WORKFLOW_POSTGRES_MAX_POOL_SIZE: "2",
          WORKFLOW_POSTGRES_WORKER_CONCURRENCY: "1",
          WORKFLOW_POSTGRES_ENCRYPTION_KEYS: JSON.stringify([
            { id: "fixture", from: 0, key: key.toString("base64") },
          ]),
          PORT: "3000",
          WORKFLOW_LOCAL_BASE_URL: "http://127.0.0.1:3000",
        };
        const load = loadFor(deployment);
        await expect(
          startConfiguredWorkflowWorker(
            {
              ...env,
              WORKFLOW_POSTGRES_DEPLOYMENT_ID: `entry-${"c".repeat(40)}`,
            },
            {},
            load,
          ),
        ).rejects.toThrow("does not match release identity");
        expect(loads).toBe(runs.length);
        await startConfiguredWorkflowWorker(env, {}, load);
        const run = await start(
          { workflowId: "workflow//fixture//release" },
          [],
          {
            world: worlds[worlds.length - 1],
            runtime: "node",
          },
        );
        runs.push({ id: run.runId, deployment });
      }
      for (const run of runs) {
        const [row] =
          await observer`select deployment_id, status from workflow.workflow_runs where id=${run.id}`;
        expect(row?.deployment_id).toBe(run.deployment);
        expect(row?.status).toBe("pending");
        const [jobs] =
          await observer`select count(*)::int as n from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id=j.task_id where t.identifier in (${prefix + run.deployment + "_flows"}, ${prefix + run.deployment + "_flows_executor"})`;
        expect(jobs?.n).toBe(1);
      }
      expect(loads).toBe(2);
    } finally {
      for (const world of worlds) await world.close?.();
      await observer?.end();
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end();
    }
  },
  30_000,
);
