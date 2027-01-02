import assert from "node:assert/strict";
import { createServer } from "node:http";
import { realpath } from "node:fs/promises";
import postgres from "postgres";
import { createWorld, migrateDatabase } from "@workflow/world-postgres";
import { start } from "workflow/api";
import { observeRetainedRunRelease } from "../../../../apps/web/lib/release-admission/retained-run-release.ts";

const port = Number(process.env.ENTRY_FIXTURE_PORT);
const password = process.env.ENTRY_FIXTURE_PASSWORD;
assert.ok(Number.isInteger(port) && port > 1024 && port <= 65535);
assert.match(password, /^[0-9a-f]{48}$/);
const opts = {
  host: "127.0.0.1",
  port,
  user: "fixture",
  password,
  max: 2,
  connect_timeout: 3,
};
const admin = postgres({ ...opts, database: "postgres" });
const apps = new Set(),
  worlds = new Set();
const prefix = "entry_restore_fixture_";
const oldRelease = "entry-" + "a".repeat(40);
const newRelease = "entry-" + "b".repeat(40);
const key = Buffer.alloc(32, 7);
const workflow = "workflow//fixture//release";
let dispatches = 0,
  fallbackCalls = 0;
const url = (database) =>
  `postgresql://fixture:${encodeURIComponent(password)}@127.0.0.1:${port}/${database}`;
const server = createServer((_req, res) => {
  fallbackCalls++;
  res.writeHead(500).end("fixture fallback forbidden");
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
process.env.WORKFLOW_LOCAL_BASE_URL = `http://127.0.0.1:${server.address().port}`;
process.env.WORKFLOW_QUEUE_NAMESPACE = "restorefixture";
const openApp = (name) => {
  const q = postgres({ ...opts, database: name });
  apps.add(q);
  return q;
};
const openWorld = (db, deploymentId = newRelease) => {
  const w = createWorld({
    connectionString: url(db),
    deploymentId,
    jobPrefix: prefix,
    skipWorkers: true,
    enableInvoke: false,
    queueConcurrency: 1,
    encryptionKeys: [{ id: "fixture", from: 0, key }],
  });
  worlds.add(w);
  return w;
};
async function closeApp(q) {
  await q.end();
  apps.delete(q);
}
async function closeWorld(w) {
  await w.close?.();
  worlds.delete(w);
}
async function clone(name, template) {
  // Source connections closed before a PostgreSQL template copy.
  assert.match(name, /^fixture_(?:app|world)_[a-z_]+$/);
  assert.match(template, /^fixture_(?:app|world)_[a-z_]+$/);
  await admin`create database ${admin(name)} template ${admin(template)}`;
}
async function startRun(w, deploymentId) {
  dispatches++;
  return start({ workflowId: workflow }, [], {
    world: w,
    runtime: "node",
    deploymentId,
  });
}
async function addCommand(app, id, runId, deployment, state) {
  await app`insert into fixture_commands(command_id,run_id,expected_deployment,workflow_name,state)
    values(${id},${runId},${deployment},${workflow},${state})`;
}
async function stamp(app, db, checkpoint) {
  await app`update fixture_checkpoint set token=${checkpoint}, admission_closed=true where slot=1`;
  const q = openApp(db);
  try {
    await q`update fixture_checkpoint set token=${checkpoint}, admission_closed=true where slot=1`;
  } finally {
    await closeApp(q);
  }
}

// This is expressly a fixture verifier, not production admission authority.
// A real trusted adapter must establish the fence and exact app receipt from
// committed Entry state. Marker equality alone is insufficient; every
// application binding must resolve through the actual pinned World reader.
async function verifyRestore(appDB, worldDB) {
  const app = openApp(appDB);
  const meta = openApp(worldDB);
  const world = openWorld(worldDB);
  try {
    const [a] =
      await app`select token,admission_closed from fixture_checkpoint where slot=1`;
    const [w] =
      await meta`select token,admission_closed from fixture_checkpoint where slot=1`;
    if (
      !a ||
      !w ||
      a.token !== w.token ||
      !a.admission_closed ||
      !w.admission_closed
    )
      return { status: "closed", reason: "checkpoint/fence mismatch" };
    const rows =
      await app`select command_id,run_id,expected_deployment,workflow_name,state from fixture_commands order by command_id`;
    for (const row of rows) {
      const observed = await observeRetainedRunRelease(world, {
        runId: row.run_id,
        workflowName: row.workflow_name,
      });
      if (
        observed.kind !== "observed" ||
        observed.deploymentId !== row.expected_deployment
      )
        return { status: "closed", reason: "world run binding unverified" };
    }
    // Closed synthetic source stores remain frozen while checking the copies.
    // A real controller must authenticate an exclusive cross-store fence.
    const reconciled = await app.begin(async (tx) => {
      const [f] =
        await tx`select token,admission_closed from fixture_checkpoint where slot=1 for update`;
      assert.equal(f.token, a.token);
      assert.equal(f.admission_closed, true);
      const updated =
        await tx`update fixture_commands set state='settled' where state='unknown' returning command_id`;
      return updated.map((r) => r.command_id);
    });
    return { status: "ready-for-reopen", reconciled, rows: rows.length };
  } finally {
    await closeWorld(world);
    await closeApp(meta);
    await closeApp(app);
  }
}
async function counts(db) {
  const q = openApp(db);
  try {
    return (await q`select count(*)::int n from workflow.workflow_runs`)[0].n;
  } finally {
    await closeApp(q);
  }
}
async function queueCounts(db) {
  const q = openApp(db);
  try {
    const result = {};
    for (const deployment of [oldRelease, newRelease]) {
      const [row] =
        await q`select count(*)::int as n from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id=j.task_id where t.identifier in (${prefix + deployment + "_flows"},${prefix + deployment + "_flows_executor"})`;
      result[deployment] = row.n;
    }
    return result;
  } finally {
    await closeApp(q);
  }
}
async function appState(db) {
  const q = openApp(db);
  try {
    return {
      commands:
        await q`select command_id,run_id,expected_deployment,state from fixture_commands order by command_id`,
      checkpoint: (
        await q`select token,admission_closed from fixture_checkpoint where slot=1`
      )[0],
    };
  } finally {
    await closeApp(q);
  }
}

try {
  const [identity] =
    await admin`select current_setting('data_directory') d,current_setting('server_version') v,current_user u`;
  assert.equal(
    await realpath(identity.d),
    await realpath(process.env.ENTRY_FIXTURE_PGDIR),
  );
  assert.equal(identity.v, "17.12");
  assert.equal(identity.u, "fixture");
  assert.equal(process.versions.node.split(".")[0], "24");
  await admin`create database fixture_app_original`;
  await admin`create database fixture_world_original`;
  const migrated = await migrateDatabase(url("fixture_world_original"));
  assert.equal(migrated.applied.length, 39);
  let app = openApp("fixture_app_original");
  let meta = openApp("fixture_world_original");
  for (const q of [app, meta]) {
    await q`create table fixture_checkpoint(slot int primary key check(slot=1),token text not null, admission_closed bool not null)`;
    await q`insert into fixture_checkpoint values (1,'initial',true)`;
  }
  await closeApp(meta);
  await app`create table fixture_commands(command_id text primary key,run_id text unique not null,
    expected_deployment text not null,workflow_name text not null,state text not null check(state in ('accepted','unknown','settled')))`;
  let old = openWorld("fixture_world_original", oldRelease);
  let current = openWorld("fixture_world_original", newRelease);
  const predecessor = await startRun(old, oldRelease);
  const accepted = await startRun(current, newRelease);
  await addCommand(
    app,
    "predecessor",
    predecessor.runId,
    oldRelease,
    "settled",
  );
  await addCommand(
    app,
    "accepted-clean",
    accepted.runId,
    newRelease,
    "accepted",
  );
  await stamp(app, "fixture_world_original", "clean-generation");
  await closeWorld(old);
  await closeWorld(current);
  await closeApp(app);
  await clone("fixture_app_clean", "fixture_app_original");
  await clone("fixture_world_clean", "fixture_world_original");

  app = openApp("fixture_app_original");
  old = openWorld("fixture_world_original", oldRelease);
  current = openWorld("fixture_world_original", newRelease);
  const pinned = await observeRetainedRunRelease(current, {
    runId: predecessor.runId,
    workflowName: workflow,
  });
  assert.equal(pinned.kind, "observed");
  assert.equal(pinned.deploymentId, oldRelease);
  const continuation = await startRun(old, pinned.deploymentId);
  await addCommand(
    app,
    "continuation",
    continuation.runId,
    oldRelease,
    "settled",
  );
  let lostRunId;
  const losingProducer = {
    ...current,
    queue: async (...args) => {
      await current.queue(...args);
      assert.equal(typeof args[1].runId, "string");
      lostRunId = args[1].runId;
      throw new Error("synthetic committed acknowledgement loss");
    },
  };
  await assert.rejects(
    startRun(losingProducer, newRelease),
    /synthetic committed acknowledgement loss/,
  );
  assert.equal(typeof lostRunId, "string");
  // The synthetic transport preserves the exact proposed ID. Production
  // admission must independently persist/authenticate equivalent binding;
  // this test does not implement that missing authority.
  await addCommand(app, "accepted-unknown", lostRunId, newRelease, "unknown");
  await stamp(app, "fixture_world_original", "matched-generation");
  await closeWorld(old);
  await closeWorld(current);
  await closeApp(app);
  await clone("fixture_app_matched", "fixture_app_original");
  await clone("fixture_app_mismatch", "fixture_app_original");
  await clone("fixture_world_matched", "fixture_world_original");
  await clone("fixture_world_earlier", "fixture_world_clean");
  await clone("fixture_world_bad_token_only", "fixture_world_clean");

  const initialDispatches = dispatches;
  const clean = await verifyRestore("fixture_app_clean", "fixture_world_clean");
  assert.deepEqual(clean, {
    status: "ready-for-reopen",
    reconciled: [],
    rows: 2,
  });
  const before = await appState("fixture_app_mismatch");
  const bad = await verifyRestore(
    "fixture_app_mismatch",
    "fixture_world_earlier",
  );
  assert.deepEqual(bad, {
    status: "closed",
    reason: "checkpoint/fence mismatch",
  });
  assert.deepEqual(await appState("fixture_app_mismatch"), before);
  // Synthetic corruption: matching token is not sufficient. The preceding
  // workflow copy still lacks the continuation and lost-ack run.
  meta = openApp("fixture_world_bad_token_only");
  await meta`update fixture_checkpoint set token='matched-generation' where slot=1`;
  await closeApp(meta);
  const bad2 = await verifyRestore(
    "fixture_app_mismatch",
    "fixture_world_bad_token_only",
  );
  assert.deepEqual(bad2, {
    status: "closed",
    reason: "world run binding unverified",
  });
  assert.deepEqual(await appState("fixture_app_mismatch"), before);

  const matched = await verifyRestore(
    "fixture_app_matched",
    "fixture_world_matched",
  );
  assert.deepEqual(matched, {
    status: "ready-for-reopen",
    reconciled: ["accepted-unknown"],
    rows: 4,
  });
  const again = await verifyRestore(
    "fixture_app_matched",
    "fixture_world_matched",
  );
  assert.deepEqual(again, {
    status: "ready-for-reopen",
    reconciled: [],
    rows: 4,
  });
  const after = await appState("fixture_app_matched");
  assert.equal(
    after.commands.find((r) => r.command_id === "accepted-unknown").state,
    "settled",
  );
  assert.equal(
    after.commands.find((r) => r.command_id === "continuation")
      .expected_deployment,
    oldRelease,
  );
  assert.equal(after.checkpoint.admission_closed, true);
  assert.equal(await counts("fixture_world_matched"), 4);
  assert.equal(await counts("fixture_world_earlier"), 2);
  const queues = await queueCounts("fixture_world_matched");
  assert.deepEqual(queues, { [oldRelease]: 2, [newRelease]: 2 });
  assert.equal(dispatches, initialDispatches);
  assert.equal(fallbackCalls, 0);
  console.log(
    "COMBINED_RESTORE_FIXTURE_PASS",
    JSON.stringify({
      pg: "17.12",
      node: process.versions.node,
      worldMigrations: migrated.applied.length,
      clean,
      matched,
      repeated: again,
      mismatched: bad,
      equalTokenMismatch: bad2,
      logicalRunRows: 4,
      oldQueueJobs: queues[oldRelease],
      newQueueJobs: queues[newRelease],
      dispatchesDuringVerification: dispatches - initialDispatches,
      fallbackCalls,
      admissionActuallyReopened: false,
    }),
  );
} finally {
  for (const w of worlds) await w.close?.();
  for (const q of apps) await q.end();
  await admin.end();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
