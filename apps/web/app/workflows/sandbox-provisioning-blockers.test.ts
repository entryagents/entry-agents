import { beforeEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { RETAINED_LEGACY_WORKSPACE_NOTICE } from "@/lib/sandbox/provisioning-blockers";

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
};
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
    return true;
  },
  clearSessionSandboxProvisioningRunIdIfOwned: async (
    _id: string,
    run: string,
  ) => {
    if (state.row.sandboxProvisioningRunId !== run) return false;
    update({ sandboxProvisioningRunId: null });
    return true;
  },
  failSessionSandboxProvisioningRunIfOwned: async (
    _id: string,
    run: string,
    message: string,
  ) => {
    if (
      state.row.sandboxProvisioningRunId !== run ||
      state.row.status === "archived"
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
mock.module("@/lib/sandbox/provisioning", () => ({
  SessionArchivedDuringProvisioningError: class extends Error {},
  provisionSessionSandbox: async () => {
    state.attempts++;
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
    if (state.error) throw new Error(state.error);
    const sandboxState = { type: "boxd", machineName: "verified-name" };
    update({ sandboxState, lifecycleState: "active" });
    return { sandboxState };
  },
}));
const { sandboxProvisioningWorkflow } = await import("./sandbox-provisioning");
mock.module("workflow/api", () => ({
  start: async () => {
    state.starts++;
    // Fast workflow finishes before the caller receives start() result.
    await sandboxProvisioningWorkflow("session-1");
    return { runId: "run-1" };
  },
  getRun: () => ({ exists: true, status: "completed", cancel: () => {} }),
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
    updatedAt: new Date(1000),
  };
  state.token = false;
  state.error = githubError;
  state.attempts = 0;
  state.starts = 0;
  state.replaceOwner = false;
  state.archiveBeforeFailure = false;
});

describe("sandbox provisioning terminal workflow behavior", () => {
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
