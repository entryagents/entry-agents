import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { createWorld, migrateDatabase } from "@workflow/world-postgres";
import postgres from "postgres";
import { resumeHook, start } from "workflow/api";
import { setWorld } from "workflow/runtime";
import { startConfiguredWorkflowWorker } from "../workflow-postgres-startup.ts";
import { observeRetainedRunRelease } from "../release-admission/retained-run-release.ts";
import { releaseBuildIdentity } from "../release-build-identity.ts";
import { startChatQueuedTurn } from "../release-admission/start.ts";

const raw = process.env.QUEUE_CONTINUITY_TEST_PORT;
const port = raw && /^\d{1,5}$/.test(raw) ? Number(raw) : 0;

test(
  "exact release startup and old hook wake/actual worker delivery on disposable PostgreSQL (native Node 24)",
  { timeout: 30_000 },
  async () => {
    assert.equal(process.versions.node.split(".")[0], "24");
    assert.equal(process.versions.bun, undefined);
    assert.ok(
      port > 0 && port <= 65535,
      "Explicit disposable localhost port required",
    );
    const database = `entry_release_fixture_${crypto.randomUUID().replaceAll("-", "")}`;
    const user = process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres";
    const opts = {
      host: "127.0.0.1",
      port,
      user,
      password: "fixture",
      connect_timeout: 3,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    const worlds: ReturnType<typeof createWorld>[] = [];
    let observer: ReturnType<typeof postgres> | undefined;
    let created = false;
    let fallbackCalls = 0;
    const loopback = createServer((_req, res) => {
      fallbackCalls++;
      res.writeHead(500).end("fixture fallback refused");
    });
    await new Promise<void>((resolve, reject) => {
      loopback.once("error", reject);
      loopback.listen(0, "127.0.0.1", resolve);
    });
    const origin = `http://127.0.0.1:${(loopback.address() as AddressInfo).port}`;
    const originalNamespace = process.env.WORKFLOW_QUEUE_NAMESPACE;
    process.env.WORKFLOW_QUEUE_NAMESPACE = "releasefixture";
    const originalBase = process.env.WORKFLOW_LOCAL_BASE_URL;
    process.env.WORKFLOW_LOCAL_BASE_URL = origin;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      observer = postgres({ ...opts, database });
      const url = `postgresql://${encodeURIComponent(user)}:fixture@127.0.0.1:${port}/${database}`;
      assert.equal((await migrateDatabase(url)).applied.length, 39);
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
          // Producers never execute jobs. Later dedicated fixture workers
          // acknowledge only synthetic deliveries; no product code runs.
          skipWorkers: true,
          enableInvoke: false,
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
          PORT: String((loopback.address() as AddressInfo).port),
          WORKFLOW_LOCAL_BASE_URL: origin,
        };
        // Both retained and current processes can have perfectly consistent
        // build and worker identities. This is not a serving authority.
        const buildIdentity = releaseBuildIdentity(env);
        assert.equal(buildIdentity.deploymentId, deployment);
        assert.equal(await buildIdentity.generateBuildId?.(), deployment);
        const load = loadFor(deployment);
        await assert.rejects(
          startConfiguredWorkflowWorker(
            {
              ...env,
              WORKFLOW_POSTGRES_DEPLOYMENT_ID: `entry-${"c".repeat(40)}`,
            },
            {},
            load,
          ),
          /does not match release identity/,
        );
        assert.equal(loads, runs.length);
        await startConfiguredWorkflowWorker(env, {}, load);
        const run = await start(
          { workflowId: "workflow//fixture//release" },
          [],
          {
            world: worlds[worlds.length - 1],
            runtime: "node",
            ...(runs.length === 0
              ? { hook: { token: "fixture-old-hook" } }
              : {}),
          },
        );
        runs.push({ id: run.runId, deployment });
      }
      for (const run of runs) {
        const [row]: { deployment_id: string; status: string }[] =
          await observer<
            { deployment_id: string; status: string }[]
          >`select deployment_id, status from workflow.workflow_runs where id=${run.id}`;
        assert.equal(row?.deployment_id, run.deployment);
        assert.equal(row?.status, "pending");
        const [jobs]: { n: number }[] = await observer<
          { n: number }[]
        >`select count(*)::int as n from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id=j.task_id where t.identifier in (${prefix + run.deployment + "_flows"}, ${prefix + run.deployment + "_flows_executor"})`;
        assert.equal(jobs?.n, 1);
      }
      assert.equal(loads, 2);
      const [oldRun, newRun] = runs;
      const jobCount = async (deployment: string) => {
        const [row] = await observer!<
          { n: number }[]
        >`select count(*)::int as n from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id=j.task_id where t.identifier in (${prefix + deployment + "_flows"}, ${prefix + deployment + "_flows_executor"})`;
        return row?.n as number;
      };
      assert.ok((await jobCount(oldRun.deployment)) >= 1);
      assert.equal(await jobCount(newRun.deployment), 1);
      const deliveries: { deployment: string; id: string }[] = [];
      const worker = (deployment: string) => {
        const world = createWorld({
          connectionString: url,
          deploymentId: deployment,
          jobPrefix: prefix,
          queueConcurrency: 1,
          pollInterval: 50,
          skipWorkers: false,
          enableInvoke: false,
          encryptionKeys: [{ id: "fixture", from: 0, key }],
        });
        worlds.push(world);
        const queuePrefix = "__releasefixture_wkf_workflow_";
        world.registerHandler(
          queuePrefix,
          world.createQueueHandler(queuePrefix, async (payload) => {
            const id = (payload as { runId?: unknown }).runId;
            if (typeof id !== "string")
              throw new Error("fixture refused unknown payload");
            deliveries.push({ deployment, id });
          }),
        );
        return world;
      };
      const waitFor = async (predicate: () => boolean | Promise<boolean>) => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await sleep(25);
        }
        throw new Error("fixture delivery deadline");
      };
      const currentWorker = worker(newRun.deployment);
      await currentWorker.start();
      await waitFor(() => deliveries.some((x) => x.id === newRun.id));
      await waitFor(async () => (await jobCount(newRun.deployment)) === 0);
      assert.ok(
        deliveries.every(
          (x) => x.id === newRun.id && x.deployment === newRun.deployment,
        ),
      );
      assert.ok((await jobCount(oldRun.deployment)) >= 1);
      const oldWorker = worker(oldRun.deployment);
      await oldWorker.start();
      await waitFor(() => deliveries.some((x) => x.id === oldRun.id));
      assert.ok(
        deliveries.every((x) =>
          runs.some(
            (run) => run.id === x.id && run.deployment === x.deployment,
          ),
        ),
      );
      // Drain the initial old delivery before testing a newly enqueued wake.
      await waitFor(async () => (await jobCount(oldRun.deployment)) === 0);
      if (!oldWorker.close)
        throw new Error("fixture requires explicit worker shutdown");
      await oldWorker.close();
      worlds.splice(worlds.indexOf(oldWorker), 1);
      const oldDeliveries = deliveries.filter((x) => x.id === oldRun.id).length;
      assert.equal(await jobCount(oldRun.deployment), 0);
      assert.equal(await jobCount(newRun.deployment), 0);
      setWorld(worlds[1]);
      const resumed = await resumeHook("fixture-old-hook", { approved: true });
      assert.equal(resumed.runId, oldRun.id);
      const [event] = await observer<
        { n: number }[]
      >`select count(*)::int as n from workflow.workflow_events where run_id=${oldRun.id} and type='hook_received'`;
      assert.equal(event?.n, 1);
      // Current release worker is active. Newly queued old-run wakes stay
      // on the old deployment, not on that current worker.
      assert.ok((await jobCount(oldRun.deployment)) >= 1);
      assert.equal(await jobCount(newRun.deployment), 0);
      assert.equal(
        deliveries.filter((x) => x.id === oldRun.id).length,
        oldDeliveries,
      );
      const restartedOldWorker = worker(oldRun.deployment);
      await restartedOldWorker.start();
      await waitFor(
        () =>
          deliveries.filter((x) => x.id === oldRun.id).length > oldDeliveries,
      );
      await waitFor(async () => (await jobCount(oldRun.deployment)) === 0);
      assert.ok(
        deliveries.every((x) =>
          runs.some(
            (run) => run.id === x.id && run.deployment === x.deployment,
          ),
        ),
      );
      assert.equal(await jobCount(newRun.deployment), 0);
      // The predecessor is observed via the authoritative World run record,
      // not request metadata, process environment, or a selected latest SHA.
      const workflowName = "workflow//fixture//release";
      const oldProducer = worlds[0]!;
      const currentProducer = worlds[1]!;
      const retained = await observeRetainedRunRelease(currentProducer, {
        runId: oldRun.id,
        workflowName,
      });
      assert.equal(retained.kind, "observed");
      if (retained.kind !== "observed")
        throw new Error("fixture observation failed");
      assert.equal(retained.deploymentId, oldRun.deployment);
      assert.equal(retained.releaseSha, "a".repeat(40));
      assert.deepEqual(
        await observeRetainedRunRelease(currentProducer, {
          runId: oldRun.id,
          workflowName: "workflow//wrong//scope",
        }),
        { kind: "unverified" },
      );
      assert.deepEqual(
        await observeRetainedRunRelease(currentProducer, {
          runId: "wrun_missing_fixture",
          workflowName,
        }),
        { kind: "unverified" },
      );

      // Same predecessor, different intent. Default old-world start retains
      // the old deployment; it cannot select a new independent user's turn.
      // The fixture's trusted current-release producer (not "latest") is
      // selected separately. This is transport evidence only: real app
      // admission and a durable controller fence are still absent.
      const continuation = await start({ workflowId: workflowName }, [], {
        world: oldProducer,
        runtime: "node",
        deploymentId: retained.deploymentId,
      });
      const independent = await start({ workflowId: workflowName }, [], {
        world: currentProducer,
        runtime: "node",
        deploymentId: newRun.deployment,
      });
      runs.push(
        { id: continuation.runId, deployment: oldRun.deployment },
        { id: independent.runId, deployment: newRun.deployment },
      );
      await waitFor(() =>
        [continuation.runId, independent.runId].every((id) =>
          deliveries.some((delivery) => delivery.id === id),
        ),
      );
      assert.equal(
        (
          await currentProducer.runs.get(continuation.runId, {
            resolveData: "none",
          })
        ).deploymentId,
        oldRun.deployment,
      );
      assert.equal(
        (
          await currentProducer.runs.get(independent.runId, {
            resolveData: "none",
          })
        ).deploymentId,
        newRun.deployment,
      );
      assert.ok(
        deliveries.every((delivery) =>
          runs.some(
            (run) =>
              run.id === delivery.id && run.deployment === delivery.deployment,
          ),
        ),
      );

      // Actual production compatibility alias, configured to the retained
      // process's World. Both releases passed startup/build identity checks.
      // Without a controller, an independent intent does not affect SDK
      // routing: default and "latest" both use this old World's identity.
      // No real Entry workflow is executed by these synthetic workers.
      assert.equal(await oldProducer.getDeploymentId(), oldRun.deployment);
      assert.equal(await currentProducer.getDeploymentId(), newRun.deployment);
      assert.equal(oldProducer.resolveLatestDeploymentId, undefined);
      setWorld(oldProducer);
      const defaultQueued = await startChatQueuedTurn(
        { workflowId: workflowName },
        [],
        { runtime: "node" },
      );
      const latestQueued = await startChatQueuedTurn(
        { workflowId: workflowName },
        [],
        { runtime: "node", deploymentId: "latest" },
      );
      runs.push(
        { id: defaultQueued.runId, deployment: oldRun.deployment },
        { id: latestQueued.runId, deployment: oldRun.deployment },
      );
      await waitFor(() =>
        [defaultQueued.runId, latestQueued.runId].every((id) =>
          deliveries.some((delivery) => delivery.id === id),
        ),
      );
      for (const id of [defaultQueued.runId, latestQueued.runId]) {
        const observed = await observeRetainedRunRelease(currentProducer, {
          runId: id,
          workflowName,
        });
        assert.equal(observed.kind, "observed");
        if (observed.kind !== "observed")
          throw new Error("fixture observation unavailable");
        assert.equal(observed.deploymentId, oldRun.deployment);
        assert.ok(
          deliveries
            .filter((delivery) => delivery.id === id)
            .every((delivery) => delivery.deployment === oldRun.deployment),
        );
      }
      setWorld(currentProducer);
      console.log(
        "Both valid releases; default and latest queue alias still target retained producer",
      );

      // Actual SDK, real World commit, synthetic transport lost acknowledgement.
      // A thrown start does NOT prove the run or dispatch was absent. Retain
      // the existing authority's unknown state; never create another run here.
      let lostRunId: string | undefined;
      const losingProducer = {
        ...currentProducer,
        queue: async (...args: Parameters<typeof currentProducer.queue>) => {
          await currentProducer.queue(...args);
          const payload = args[1] as { runId?: unknown };
          if (typeof payload.runId !== "string")
            throw new Error("fixture expected run ID");
          lostRunId = payload.runId;
          throw new Error("fixture lost committed queue acknowledgement");
        },
      };
      await assert.rejects(
        start({ workflowId: workflowName }, [], {
          world: losingProducer,
          runtime: "node",
          deploymentId: newRun.deployment,
        }),
        /fixture lost committed queue acknowledgement/,
      );
      assert.ok(lostRunId);
      const unknownObserved = await observeRetainedRunRelease(currentProducer, {
        runId: lostRunId,
        workflowName,
      });
      assert.equal(unknownObserved.kind, "observed");
      if (unknownObserved.kind !== "observed")
        throw new Error("fixture lost run not retained");
      assert.equal(unknownObserved.deploymentId, newRun.deployment);
      await waitFor(() =>
        deliveries.some((delivery) => delivery.id === lostRunId),
      );
      assert.ok(
        deliveries
          .filter((delivery) => delivery.id === lostRunId)
          .every((delivery) => delivery.deployment === newRun.deployment),
      );
      console.log(
        "Exact release continuation/current and committed unknown-start evidence",
      );
      assert.equal(fallbackCalls, 0);
      console.log("Synthetic worker delivery counts", {
        old: deliveries.filter((x) => x.id === oldRun.id).length,
        current: deliveries.filter((x) => x.id === newRun.id).length,
      });
    } finally {
      setWorld(undefined);
      for (const world of worlds) await world.close?.();
      await observer?.end();
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end();
      loopback.closeAllConnections();
      await new Promise<void>((resolve) => loopback.close(() => resolve()));
      if (originalNamespace === undefined)
        delete process.env.WORKFLOW_QUEUE_NAMESPACE;
      else process.env.WORKFLOW_QUEUE_NAMESPACE = originalNamespace;
      if (originalBase === undefined)
        delete process.env.WORKFLOW_LOCAL_BASE_URL;
      else process.env.WORKFLOW_LOCAL_BASE_URL = originalBase;
    }
  },
);
