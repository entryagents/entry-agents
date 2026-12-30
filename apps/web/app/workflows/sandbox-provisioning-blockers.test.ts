import { beforeEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  SandboxAdmissionCancelledError,
  SandboxAdmissionRecoveryRequiredError,
  SandboxCapacityQueuedError,
} from "@/lib/sandbox/admission-errors";
import {
  RETAINED_LEGACY_WORKSPACE_NOTICE,
  ProvisioningClaimRetainedError,
} from "@/lib/sandbox/provisioning-blockers";

const githubError = "Connect GitHub to access repositories";
const boxdError =
  "boxd workspace is missing a stable machine name; reprovision the session";
type FixtureRow = {
  id: string;
  userId: string;
  status: string;
  lifecycleState: string;
  lifecycleError: string | null;
  cloneUrl: string | null;
  sandboxState: Record<string, unknown> | null;
  sandboxProvisioningRunId: string | null;
  lifecycleRunId: string | null;
  lifecycleVersion: number;
  updatedAt: Date;
};
const state = {
  row: {} as FixtureRow,
  token: false,
  error: githubError,
  attempts: 0,
  starts: 0,
  replaceOwner: false,
  archiveBeforeFailure: false,
  beforeFailurePatch: null as Partial<FixtureRow> | null,
  queueMode: false,
  queueExists: false,
  otherActiveWorkspaces: 3,
  providerCreates: 0,
  waitCalls: [] as string[],
  expectedQueueIds: [] as Array<string | undefined>,
  onSleep: null as (() => void) | null,
  recoveryRequired: false,
  retainedClaim: false,
};
let concurrentStart = false;
let workerWins = false;
let workerProvisionEntered: (() => void) | null = null;
let releaseWorkerProvision: (() => void) | null = null;
let workerProvisionGate: Promise<void> | null = null;
let runLive = false;
let lookupError: Error | null = null;
let statusChecks = 0;
let onStatusCheck: (() => void) | undefined;
let claimCalls = 0;
let workerClaimEntered: (() => void) | null = null;
let releaseWorkerClaim: (() => void) | null = null;
let workerClaimGate: Promise<void> | null = null;
let workerRun: Promise<
  Awaited<ReturnType<typeof sandboxProvisioningWorkflow>>
> | null = null;
let replaceOnClaim = false;
let archiveOnClaim = false;
let migrateOnClaim = false;
let cancelledQueues: Array<{
  userId: string;
  sessionId: string;
  queueId: string;
}> = [];

function update(patch: Partial<FixtureRow>) {
  state.row = {
    ...state.row,
    ...patch,
    updatedAt: new Date(state.row.updatedAt.getTime() + 1),
  };
}
mock.module("server-only", () => ({}));
mock.module("workflow", () => ({
  getWorkflowMetadata: () => ({ workflowRunId: "run-1" }),
  sleep: async (duration: string) => {
    state.waitCalls.push(duration);
    state.onSleep?.();
  },
}));
mock.module("@entry-agents/sandbox", () => ({
  toErrorMessage: (e: Error) => e.message,
}));
mock.module("@/lib/sandbox/utils", () => ({
  isSandboxActive: (sandboxState: Record<string, unknown> | null) =>
    sandboxState?.machineName === "verified-name",
}));
mock.module("@/lib/github/token", () => ({
  getUserGitHubToken: async () => (state.token ? "fixture-token" : null),
}));
mock.module("@/lib/db/sessions", () => ({
  getSessionById: async () => state.row,
  claimSessionSandboxProvisioningRunId: async (
    _id: string,
    run: string,
    expected?: Date,
  ) => {
    claimCalls++;
    if (concurrentStart && !workerWins && claimCalls === 1) {
      workerClaimEntered?.();
      await workerClaimGate;
    }
    if (replaceOnClaim) {
      replaceOnClaim = false;
      update({
        sandboxProvisioningRunId: "other-run",
        lifecycleState: "provisioning",
      });
    }
    if (
      state.row.sandboxProvisioningRunId ||
      (expected && expected.getTime() !== state.row.updatedAt.getTime())
    )
      return false;
    update({
      sandboxProvisioningRunId: run,
      lifecycleState: "provisioning",
      lifecycleError: null,
    });
    if (concurrentStart && !workerWins && claimCalls === 2) {
      if (archiveOnClaim)
        update({ status: "archived", lifecycleState: "archived" });
      if (migrateOnClaim) update({ lifecycleState: "migrating" });
      releaseWorkerClaim?.();
    }
    return true;
  },
  clearSessionSandboxProvisioningRunIdIfOwned: async (
    _id: string,
    run: string,
    archivedOnly = false,
  ) => {
    if (
      state.row.sandboxProvisioningRunId !== run ||
      (archivedOnly &&
        (state.row.status !== "archived" || state.row.lifecycleRunId !== null))
    )
      return false;
    update({ sandboxProvisioningRunId: null });
    return true;
  },
  failSessionSandboxProvisioningRunIfOwned: async (
    _id: string,
    run: string,
    message: string,
    expected: Pick<FixtureRow, "lifecycleRunId" | "lifecycleVersion">,
  ) => {
    if (
      state.row.sandboxProvisioningRunId !== run ||
      state.row.status === "archived" ||
      state.row.lifecycleState !== "provisioning" ||
      state.row.lifecycleRunId !== expected.lifecycleRunId ||
      state.row.lifecycleVersion !== expected.lifecycleVersion
    )
      return false;
    update({
      sandboxProvisioningRunId: null,
      lifecycleState: "failed",
      lifecycleError: message,
    });
    return true;
  },
  updateSession: async (_id: string, patch: Partial<FixtureRow>) => {
    update(patch);
  },
}));
mock.module("@/lib/db/sandbox-admissions", () => ({
  beginSandboxAllocationDispatch: async () => {
    throw new Error("unexpected actual dispatch in workflow fixture");
  },
  recordSandboxAllocationCandidate: async () => {
    throw new Error("unexpected actual candidate in workflow fixture");
  },
  getSandboxAdmissionBySessionId: async () =>
    state.queueExists
      ? {
          queueId: "queue-4",
          status: "waiting",
          position: 1,
          expiresAt: new Date(100000),
        }
      : null,
  cancelSandboxAdmission: async (input: {
    userId: string;
    sessionId: string;
    queueId: string;
  }) => {
    cancelledQueues.push(input);
    const existed = state.queueExists;
    state.queueExists = false;
    return existed;
  },
}));
mock.module("@/lib/sandbox/provisioning", () => ({
  SessionArchivedDuringProvisioningError: class extends Error {},
  provisionSessionSandbox: async (input: {
    expectedQueueId?: string;
    provisioningRunId?: string;
  }) => {
    state.attempts++;
    if (state.retainedClaim) {
      expect(input.provisioningRunId).toBe("run-1");
      throw new ProvisioningClaimRetainedError();
    }
    if (workerWins) {
      workerProvisionEntered?.();
      await workerProvisionGate;
    }
    if (state.queueMode) {
      state.expectedQueueIds.push(input.expectedQueueId);
      if (state.recoveryRequired)
        throw new SandboxAdmissionRecoveryRequiredError();
      if (
        input.expectedQueueId &&
        (!state.queueExists || input.expectedQueueId !== "queue-4")
      )
        throw new SandboxAdmissionCancelledError();
      if (state.otherActiveWorkspaces >= 3) {
        state.queueExists = true;
        throw new SandboxCapacityQueuedError("queue-4", 1);
      }
      state.queueExists = false;
      state.providerCreates++;
    }
    if (state.replaceOwner)
      update({
        sandboxProvisioningRunId: "new-owner",
        lifecycleState: "provisioning",
        lifecycleError: null,
      });
    if (state.archiveBeforeFailure) {
      update({
        status: "archived",
        lifecycleState: "archived",
        lifecycleError: null,
      });
    }
    if (state.beforeFailurePatch) update(state.beforeFailurePatch);
    if (state.error) throw new Error(state.error);
    const sandboxState = { type: "boxd", machineName: "verified-name" };
    update({ sandboxState, lifecycleState: "active" });
    return { sandboxState };
  },
}));
const { sandboxProvisioningWorkflow } = await import("./sandbox-provisioning");
mock.module("workflow/api", () => ({
  start: async (_workflow: unknown, args: [string, string | null, boolean]) => {
    state.starts++;
    if (concurrentStart && workerWins) {
      runLive = true;
      const entered = new Promise<void>((resolve) => {
        workerProvisionEntered = resolve;
      });
      workerProvisionGate = new Promise<void>((resolve) => {
        releaseWorkerProvision = resolve;
      });
      // Worker owns the row before caller receives runId. Pause actual
      // provisioning so a second kick sees and reuses the same live owner.
      workerRun = sandboxProvisioningWorkflow(args[0], args[1], args[2]);
      await entered;
      return { runId: "run-1" };
    }
    if (concurrentStart) {
      runLive = true;
      const entered = new Promise<void>((resolve) => {
        workerClaimEntered = resolve;
      });
      workerClaimGate = new Promise<void>((resolve) => {
        releaseWorkerClaim = resolve;
      });
      // Actual worker reads the unclaimed row, then pauses immediately before
      // its compare-and-set. The caller receives the run ID and claims it.
      workerRun = sandboxProvisioningWorkflow(args[0], args[1], args[2]);
      await entered;
      return { runId: "run-1" };
    }
    // Fast workflow finishes before the caller receives start() result.
    await sandboxProvisioningWorkflow(args[0], args[1], args[2]);
    return { runId: "run-1" };
  },
  getRun: () => ({
    exists: true,
    get returnValue() {
      throw new Error("read-only status check must not hydrate payload");
    },
    get status() {
      statusChecks++;
      onStatusCheck?.();
      if (lookupError) throw lookupError;
      return runLive ? "running" : "completed";
    },
    cancel: () => {},
  }),
}));
const { kickSandboxProvisioningWorkflow } =
  await import("@/lib/sandbox/provisioning-kick");

beforeEach(() => {
  state.row = {
    id: "session-1",
    userId: "owner",
    status: "active",
    lifecycleState: "pending",
    lifecycleError: null,
    cloneUrl: "https://github.com/example/repo.git",
    sandboxState: null,
    sandboxProvisioningRunId: null,
    lifecycleRunId: null,
    lifecycleVersion: 3,
    updatedAt: new Date(1000),
  };
  state.token = false;
  state.error = githubError;
  state.attempts = 0;
  state.starts = 0;
  state.replaceOwner = false;
  state.archiveBeforeFailure = false;
  state.beforeFailurePatch = null;
  state.queueMode = false;
  state.queueExists = false;
  state.otherActiveWorkspaces = 3;
  state.providerCreates = 0;
  state.waitCalls = [];
  state.expectedQueueIds = [];
  state.onSleep = null;
  state.recoveryRequired = false;
  state.retainedClaim = false;
  concurrentStart = false;
  workerWins = false;
  workerProvisionEntered = null;
  releaseWorkerProvision = null;
  workerProvisionGate = null;
  runLive = false;
  lookupError = null;
  statusChecks = 0;
  onStatusCheck = undefined;
  claimCalls = 0;
  workerClaimEntered = null;
  releaseWorkerClaim = null;
  workerClaimGate = null;
  workerRun = null;
  replaceOnClaim = false;
  archiveOnClaim = false;
  migrateOnClaim = false;
  cancelledQueues = [];
});

describe("sandbox provisioning terminal workflow behavior", () => {
  test("central owner refusal keeps the exact retained workflow claim", async () => {
    state.retainedClaim = true;
    update({ sandboxProvisioningRunId: "run-1", lifecycleState: "hibernated" });
    const before = structuredClone(state.row);
    expect(await sandboxProvisioningWorkflow("session-1")).toEqual({
      skipped: true,
      reason: "provisioning-owner-unverified",
    });
    expect(state.row).toEqual(before);
    expect(state.attempts).toBe(1);
    expect(state.providerCreates).toBe(0);
  });

  test("unknown run observation never clears the old claim or starts another workflow", async () => {
    update({
      sandboxProvisioningRunId: "old-run",
      lifecycleState: "provisioning",
    });
    state.error = "";
    lookupError = new Error("temporary workflow transport unavailable");
    const before = structuredClone(state.row);
    expect(await kickSandboxProvisioningWorkflow("session-1")).toEqual({
      status: "skipped",
      reason: "provisioning-status-unknown",
    });
    expect(state.row).toEqual(before);
    expect(state.starts).toBe(0);
    expect(statusChecks).toBe(1);
  });

  test("confirmed terminal claims remain retained with or without admission evidence", async () => {
    for (const queueExists of [false, true]) {
      update({
        sandboxProvisioningRunId: "old-run",
        lifecycleState: "provisioning",
      });
      state.error = "";
      state.queueExists = queueExists;
      const before = structuredClone(state.row);
      expect(await kickSandboxProvisioningWorkflow("session-1")).toEqual({
        status: "skipped",
        reason: "provisioning-recovery-required",
      });
      expect(state.row).toEqual(before);
      expect(state.queueExists).toBe(queueExists);
      expect(state.starts).toBe(0);
      expect(state.attempts).toBe(0);
    }
    expect(statusChecks).toBe(2);
  });

  test("completed observation racing a verified workspace publication returns active, never starts again", async () => {
    update({
      sandboxProvisioningRunId: "old-run",
      lifecycleState: "provisioning",
    });
    onStatusCheck = () =>
      update({
        sandboxProvisioningRunId: null,
        sandboxState: { type: "boxd", machineName: "verified-name" },
        lifecycleState: "active",
      });
    expect(await kickSandboxProvisioningWorkflow("session-1")).toEqual({
      status: "active",
    });
    expect(state.starts).toBe(0);
    expect(statusChecks).toBe(1);
  });

  test("changed claim during terminal observation is retained and never starts again", async () => {
    update({
      sandboxProvisioningRunId: "old-run",
      lifecycleState: "provisioning",
    });
    onStatusCheck = () => update({ sandboxProvisioningRunId: "new-owner" });
    expect(await kickSandboxProvisioningWorkflow("session-1")).toEqual({
      status: "skipped",
      reason: "provisioning-status-unknown",
    });
    expect(state.row.sandboxProvisioningRunId).toBe("new-owner");
    expect(state.starts).toBe(0);
    expect(statusChecks).toBe(1);
  });

  test("actual caller winning the same-run claim cannot strand the worker before provisioning", async () => {
    state.error = "";
    concurrentStart = true;
    const kick = await kickSandboxProvisioningWorkflow("session-1");
    expect(kick).toEqual({ status: "started", runId: "run-1" });
    if (!workerRun) throw new Error("Worker did not reach claim boundary");
    const result = await workerRun;
    expect(result).toMatchObject({ skipped: false });
    expect(state.attempts).toBe(1);
    expect(state.row.lifecycleState).toBe("active");
    expect(state.row.sandboxProvisioningRunId).toBeNull();
  });

  test("worker winning same-run claim is acknowledged by caller and additional kick reuses live run", async () => {
    state.error = "";
    concurrentStart = true;
    workerWins = true;
    expect(await kickSandboxProvisioningWorkflow("session-1")).toEqual({
      status: "started",
      runId: "run-1",
    });
    expect(state.row.sandboxProvisioningRunId).toBe("run-1");
    expect(await kickSandboxProvisioningWorkflow("session-1")).toEqual({
      status: "existing",
      runId: "run-1",
    });
    expect(state.starts).toBe(1);
    expect(state.attempts).toBe(1);
    if (!workerRun || !releaseWorkerProvision)
      throw new Error("Worker did not reach provisioning boundary");
    releaseWorkerProvision();
    expect(await workerRun).toMatchObject({ skipped: false });
    expect(state.row.sandboxProvisioningRunId).toBeNull();
    expect(state.row.lifecycleState).toBe("active");
    expect(state.attempts).toBe(1);
  });

  test("same-run claim race with concurrent archive cancels only its exact waiting queue", async () => {
    state.error = "";
    state.queueExists = true;
    concurrentStart = true;
    archiveOnClaim = true;
    expect(
      await kickSandboxProvisioningWorkflow("session-1", "queue-4"),
    ).toEqual({ status: "started", runId: "run-1" });
    if (!workerRun) throw new Error("Worker did not run");
    expect(await workerRun).toEqual({
      skipped: true,
      reason: "session-archived",
    });
    expect(state.attempts).toBe(0);
    expect(cancelledQueues).toEqual([
      { userId: "owner", sessionId: "session-1", queueId: "queue-4" },
    ]);
    expect(state.queueExists).toBe(false);
    expect(state.row.sandboxProvisioningRunId).toBeNull();
    expect(state.row.status).toBe("archived");
  });

  test("same-run lifecycle changed to migration never consumes or clears uncertain waiting queue", async () => {
    state.error = "";
    state.queueExists = true;
    concurrentStart = true;
    migrateOnClaim = true;
    await kickSandboxProvisioningWorkflow("session-1", "queue-4");
    if (!workerRun) throw new Error("Worker did not run");
    expect(await workerRun).toEqual({ skipped: true, reason: "run-replaced" });
    expect(state.attempts).toBe(0);
    expect(cancelledQueues).toEqual([]);
    expect(state.queueExists).toBe(true);
    expect(state.row.sandboxProvisioningRunId).toBe("run-1");
    expect(state.row.lifecycleState).toBe("migrating");
  });

  test("failed worker CAS with a different owner remains fenced", async () => {
    state.error = "";
    replaceOnClaim = true;
    expect(await sandboxProvisioningWorkflow("session-1")).toEqual({
      skipped: true,
      reason: "run-replaced",
    });
    expect(state.attempts).toBe(0);
    expect(state.row.sandboxProvisioningRunId).toBe("other-run");
  });

  test("known GitHub blocker completes once and repeated delivery does not acquire a claim", async () => {
    expect(await sandboxProvisioningWorkflow("session-1")).toEqual({
      skipped: true,
      reason: "blocked-setup",
      blocker: "missing-github-token",
    });
    expect(state.row.lifecycleState).toBe("failed");
    expect(state.row.sandboxProvisioningRunId).toBeNull();
    expect(await sandboxProvisioningWorkflow("session-1")).toMatchObject({
      blocker: "missing-github-token",
    });
    expect(state.attempts).toBe(1);
  });
  test("fast terminal workflow cannot be reclaimed or overwritten by late starter; reconnect unblocks", async () => {
    await kickSandboxProvisioningWorkflow("session-1");
    expect(state.row.lifecycleState).toBe("failed");
    expect(state.row.sandboxProvisioningRunId).toBeNull();
    expect(await kickSandboxProvisioningWorkflow("session-1")).toEqual({
      status: "skipped",
    });
    expect(state.starts).toBe(1);
    state.token = true;
    state.error = "";
    await kickSandboxProvisioningWorkflow("session-1");
    expect(state.starts).toBe(2);
    expect(state.attempts).toBe(2);
  });
  test("invalid Boxd identity suppresses auto-start until explicitly repaired", async () => {
    state.error = boxdError;
    state.row.sandboxState = { type: "boxd" };
    expect(await sandboxProvisioningWorkflow("session-1")).toMatchObject({
      blocker: "invalid-boxd-identity",
    });
    expect(await kickSandboxProvisioningWorkflow("session-1")).toEqual({
      status: "skipped",
    });
    expect(state.starts).toBe(0);
    update({ sandboxState: { type: "boxd", machineName: "repaired-name" } });
    state.error = "";
    await kickSandboxProvisioningWorkflow("session-1");
    expect(state.starts).toBe(1);
  });
  test("late blocked result does not clear or overwrite successor run", async () => {
    state.replaceOwner = true;
    expect(await sandboxProvisioningWorkflow("session-1")).toEqual({
      skipped: true,
      reason: "run-replaced",
    });
    expect(state.row.sandboxProvisioningRunId).toBe("new-owner");
    expect(state.row.lifecycleState).toBe("provisioning");
    expect(state.row.lifecycleError).toBeNull();
  });
  test("late lifecycle identity or version retains original provisioning claim on failure", async () => {
    for (const changed of [
      { lifecycleRunId: "new-lifecycle" },
      { lifecycleVersion: 4 },
      { lifecycleState: "migrating" },
    ]) {
      for (const message of [
        githubError,
        "HTTP 502",
        "SANDBOX_CONCURRENCY_LIMIT_REACHED: all slots occupied",
      ]) {
        update({
          status: "active",
          lifecycleState: "provisioning",
          lifecycleVersion: 3,
          lifecycleRunId: null,
          sandboxProvisioningRunId: "run-1",
          lifecycleError: null,
        });
        state.beforeFailurePatch = changed;
        state.error = message;
        expect(await sandboxProvisioningWorkflow("session-1")).toEqual({
          skipped: true,
          reason: "provisioning-owner-unverified",
        });
        expect(state.row.sandboxProvisioningRunId).toBe("run-1");
        expect(state.row.lifecycleError).toBeNull();
        expect(state.row).toMatchObject(changed);
      }
    }
  });
  test("unchanged healthy sleeping lifecycle marker does not block successful provisioning", async () => {
    update({ lifecycleRunId: "healthy-sleeping-run" });
    state.error = "";
    expect(await sandboxProvisioningWorkflow("session-1")).toMatchObject({
      skipped: false,
    });
    expect(state.row.sandboxProvisioningRunId).toBeNull();
    expect(state.row.lifecycleRunId).toBe("healthy-sleeping-run");
    expect(state.row.lifecycleState).toBe("active");
  });
  test("unchanged lifecycle identity permits normal failure settlement", async () => {
    update({ lifecycleRunId: "healthy-existing-lease" });
    expect(await sandboxProvisioningWorkflow("session-1")).toMatchObject({
      skipped: true,
      reason: "blocked-setup",
    });
    expect(state.row.sandboxProvisioningRunId).toBeNull();
    expect(state.row.lifecycleRunId).toBe("healthy-existing-lease");
    expect(state.row.lifecycleState).toBe("failed");
  });
  test("archive during blocked provisioning releases only its own claim", async () => {
    state.archiveBeforeFailure = true;
    expect(await sandboxProvisioningWorkflow("session-1")).toEqual({
      skipped: true,
      reason: "run-replaced",
    });
    expect(state.row.lifecycleState).toBe("archived");
    expect(state.row.lifecycleError).toBeNull();
    expect(state.row.sandboxProvisioningRunId).toBeNull();
  });
  test("successful fast workflow reports active and cannot reacquire a cleared claim", async () => {
    state.error = "";
    expect(await kickSandboxProvisioningWorkflow("session-1")).toEqual({
      status: "active",
    });
    expect(state.row.sandboxProvisioningRunId).toBeNull();
    expect(state.row.lifecycleState).toBe("active");
    expect(state.attempts).toBe(1);
  });
  test("compare-and-set claim clearing keeps a monotonic database timestamp", () => {
    // SQL is verified at the source boundary, not by the mock DB clock above.
    const dbSource = readFileSync(
      new URL("../../lib/db/sessions.ts", import.meta.url),
      "utf8",
    );
    const clear = dbSource.slice(
      dbSource.indexOf(
        "export async function clearSessionSandboxProvisioningRunIdIfOwned(",
      ),
      dbSource.indexOf("export async function deleteSession("),
    );
    expect(clear).toContain("GREATEST(clock_timestamp()::timestamp");
    expect(clear).toContain("interval '1 millisecond'");
    expect(clear).not.toContain("updatedAt: new Date()");
  });
  test("capacity exhaustion settles once without Workflow retries and may be explicitly retried", async () => {
    state.error =
      "SANDBOX_CONCURRENCY_LIMIT_REACHED: all three workspaces are busy";
    expect(await sandboxProvisioningWorkflow("session-1")).toEqual({
      skipped: true,
      reason: "capacity-unavailable",
    });
    expect(state.attempts).toBe(1);
    expect(state.row.sandboxProvisioningRunId).toBeNull();
    expect(state.row.lifecycleError).toBe(state.error);

    state.error = "";
    expect(await kickSandboxProvisioningWorkflow("session-1")).toEqual({
      status: "active",
    });
    expect(state.attempts).toBe(2);
  });

  test("capacity failure cannot overwrite a newer owner or archived session", async () => {
    state.error = "SANDBOX_CONCURRENCY_LIMIT_REACHED: all slots occupied";
    state.replaceOwner = true;
    expect(await sandboxProvisioningWorkflow("session-1")).toEqual({
      skipped: true,
      reason: "run-replaced",
    });
    expect(state.row.sandboxProvisioningRunId).toBe("new-owner");
    expect(state.row.lifecycleError).toBeNull();
  });

  test("late unrelated transient error cannot overwrite a successor run", async () => {
    state.error = "HTTP 502";
    state.replaceOwner = true;
    expect(await sandboxProvisioningWorkflow("session-1")).toEqual({
      skipped: true,
      reason: "run-replaced",
    });
    expect(state.row.sandboxProvisioningRunId).toBe("new-owner");
    expect(state.row.lifecycleState).toBe("provisioning");
    expect(state.row.lifecycleError).toBeNull();
  });

  test("retained legacy handle blocks automatic retries until explicit repair changes its state", async () => {
    state.error = RETAINED_LEGACY_WORKSPACE_NOTICE;
    state.row.sandboxState = { type: "modal", sandboxId: "retained" };
    expect(await sandboxProvisioningWorkflow("session-1")).toMatchObject({
      blocker: "retained-legacy-workspace",
    });
    expect(await kickSandboxProvisioningWorkflow("session-1")).toEqual({
      status: "skipped",
    });
    expect(state.attempts).toBe(1);
    update({ sandboxState: { type: "boxd", machineName: "repaired-name" } });
    state.error = "";
    expect(await kickSandboxProvisioningWorkflow("session-1")).toEqual({
      status: "active",
    });
    expect(state.attempts).toBe(2);
  });

  test("unrelated transient error remains eligible for normal workflow retry", async () => {
    state.error = "HTTP 502";
    await expect(sandboxProvisioningWorkflow("session-1")).rejects.toThrow(
      "HTTP 502",
    );
    expect(state.row.lifecycleState).toBe("failed");
  });
});

describe("durable capacity wait", () => {
  beforeEach(() => {
    state.queueMode = true;
    state.error = "";
  });
  test("a fourth workspace waits without allocating, then resumes the same queued request when one slot frees", async () => {
    state.onSleep = () => {
      expect(state.providerCreates).toBe(0);
      expect(state.otherActiveWorkspaces).toBe(3);
      expect(state.row.sandboxProvisioningRunId).toBe("run-1");
      expect(state.row.lifecycleState).toBe("provisioning");
      // Existing workspaces are not preempted; a separate actor releases one.
      state.otherActiveWorkspaces--;
    };
    expect(await sandboxProvisioningWorkflow("session-1")).toMatchObject({
      skipped: false,
    });
    expect(state.expectedQueueIds).toEqual([undefined, "queue-4"]);
    expect(state.waitCalls).toEqual(["15s"]);
    expect(state.providerCreates).toBe(1);
    expect(state.row.sandboxProvisioningRunId).toBeNull();
    expect(state.row.lifecycleState).toBe("active");
  });
  test("explicit POST worker starts with exact existing queue ID and never creates a second request", async () => {
    state.queueExists = true;
    state.onSleep = () => {
      state.otherActiveWorkspaces = 2;
    };
    expect(
      await kickSandboxProvisioningWorkflow("session-1", "queue-4"),
    ).toEqual({ status: "active" });
    expect(state.expectedQueueIds).toEqual(["queue-4", "queue-4"]);
    expect(state.providerCreates).toBe(1);
  });
  test("cancel while sleeping settles without a fresh request or provider allocation", async () => {
    state.onSleep = () => {
      state.queueExists = false;
      state.otherActiveWorkspaces = 2;
    };
    expect(await sandboxProvisioningWorkflow("session-1")).toEqual({
      skipped: true,
      reason: "capacity-cancelled",
    });
    expect(state.expectedQueueIds).toEqual([undefined, "queue-4"]);
    expect(state.providerCreates).toBe(0);
    expect(state.row.sandboxProvisioningRunId).toBeNull();
  });
  test("a replacement run claim blocks the sleeping worker from making another provider call", async () => {
    state.onSleep = () => {
      update({ sandboxProvisioningRunId: "replacement" });
      state.otherActiveWorkspaces = 2;
    };
    expect(await sandboxProvisioningWorkflow("session-1")).toEqual({
      skipped: true,
      reason: "run-replaced",
    });
    expect(state.attempts).toBe(1);
    expect(state.providerCreates).toBe(0);
    expect(state.row.sandboxProvisioningRunId).toBe("replacement");
    expect(state.queueExists).toBe(true);
  });
  test("archiving a sleeping queued workspace releases its own waiting row only", async () => {
    state.onSleep = () => {
      update({ status: "archived", lifecycleState: "archived" });
    };
    expect(await sandboxProvisioningWorkflow("session-1")).toEqual({
      skipped: true,
      reason: "session-archived",
    });
    expect(state.queueExists).toBe(false);
    expect(state.providerCreates).toBe(0);
    expect(state.row.lifecycleState).toBe("archived");
    expect(state.row.sandboxProvisioningRunId).toBeNull();
  });
  test("already canceled initial queue cannot acquire a claim or call provision", async () => {
    expect(await sandboxProvisioningWorkflow("session-1", "queue-4")).toEqual({
      skipped: true,
      reason: "capacity-cancelled",
    });
    expect(state.attempts).toBe(0);
    expect(state.row.sandboxProvisioningRunId).toBeNull();
  });
  test("capacity wait has a hard timeout without a model retry or provider action", async () => {
    expect(await sandboxProvisioningWorkflow("session-1")).toEqual({
      skipped: true,
      reason: "capacity-cancelled",
    });
    expect(state.waitCalls).toHaveLength(120);
    expect(state.expectedQueueIds).toHaveLength(121);
    expect(state.queueExists).toBe(false);
    expect(state.providerCreates).toBe(0);
    expect(state.row.sandboxProvisioningRunId).toBeNull();
    expect(state.otherActiveWorkspaces).toBe(3);
  });
  test("uncertain reservation is terminal and never silently retried", async () => {
    state.recoveryRequired = true;
    expect(await sandboxProvisioningWorkflow("session-1")).toEqual({
      skipped: true,
      reason: "admission-recovery-required",
    });
    expect(state.attempts).toBe(1);
    expect(state.waitCalls).toHaveLength(0);
    expect(state.providerCreates).toBe(0);
  });
});
