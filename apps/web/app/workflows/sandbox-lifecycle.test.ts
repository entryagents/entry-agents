import { beforeEach, expect, mock, test } from "bun:test";

const lease = "lifecycle-boxd-v2:fixture";
const scope = { userId: "owner", machineId: "vm", lifecycleVersion: 5 };
let row = {
  id: "session",
  userId: "owner",
  status: "completed",
  lifecycleState: "active",
  lifecycleVersion: 5,
  lifecycleRunId: lease as string | null,
  sandboxState: { type: "boxd", machineId: "vm" },
};
let afterSleep: () => void = () => {};
const evaluate = mock(async () => ({
  action: "skipped" as const,
  reason: "verified-delete-disabled",
}));
const updates = mock(async () => {});
const clear = mock(async (_sessionId: string, runId: string) => {
  if (row.lifecycleRunId !== runId) return false;
  row = { ...row, lifecycleRunId: null };
  return true;
});
mock.module("server-only", () => ({}));
mock.module("workflow", () => ({
  sleep: async () => {
    afterSleep();
  },
}));
mock.module("@/lib/db/sessions", () => ({
  getSessionById: async () => structuredClone(row),
  updateSession: updates,
  clearSessionLifecycleRunIdIfOwned: clear,
}));
mock.module("@/lib/sandbox/lifecycle", () => ({
  getLifecycleDueAtMs: () => Date.now(),
  evaluateSandboxLifecycle: evaluate,
}));
const { sandboxLifecycleWorkflow } = await import("./sandbox-lifecycle");
beforeEach(() => {
  row = {
    id: "session",
    userId: "owner",
    status: "completed",
    lifecycleState: "active",
    lifecycleVersion: 5,
    lifecycleRunId: lease,
    sandboxState: { type: "boxd", machineId: "vm" },
  };
  afterSleep = () => {};
  evaluate.mockClear();
  updates.mockClear();
  clear.mockClear();
});

test("new lifecycle worker does not reclaim an empty or replaced lease", async () => {
  row.lifecycleRunId = null;
  await sandboxLifecycleWorkflow(
    "session",
    "sandbox-created",
    lease,
    "standard",
    scope,
  );
  expect(updates).not.toHaveBeenCalled();
  expect(evaluate).not.toHaveBeenCalled();
  expect(row.lifecycleRunId).toBeNull();
});
test("after sleep, new Boxd worker refuses new machine or owner and cannot clear successor lease", async () => {
  afterSleep = () => {
    row = {
      ...row,
      lifecycleRunId: "new-lease",
      sandboxState: { type: "boxd", machineId: "new-vm" },
    };
  };
  await sandboxLifecycleWorkflow(
    "session",
    "sandbox-created",
    lease,
    "standard",
    scope,
  );
  expect(evaluate).not.toHaveBeenCalled();
  expect(row.lifecycleRunId).toBe("new-lease");
});
test("correct machine and owner may evaluate existing typed safety skip; exact lease clears only itself", async () => {
  const result = await sandboxLifecycleWorkflow(
    "session",
    "sandbox-created",
    lease,
    "standard",
    scope,
  );
  expect(evaluate).toHaveBeenCalledTimes(1);
  expect(result).toEqual({
    skipped: false,
    evaluation: { action: "skipped", reason: "verified-delete-disabled" },
  });
  expect(row.lifecycleRunId).toBeNull();
});
