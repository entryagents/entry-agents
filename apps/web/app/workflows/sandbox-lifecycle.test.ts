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
const activeChats = mock(async () => [
  { id: "chat", activeStreamId: "wrun_fixture" },
]);
const verify = mock(
  async (_runId: string): Promise<"alive" | "gone" | "unknown"> => "alive",
);
const defer = mock(
  async (
    _sessionId: string,
    _runId: string,
    _scope: typeof scope,
    _witness: { chatId: string; streamId: string },
  ) => false,
);
mock.module("server-only", () => ({}));
mock.module("@/lib/workflow-run-recovery", () => ({ verifyRunState: verify }));
mock.module("workflow", () => ({
  sleep: async () => {
    afterSleep();
  },
}));
mock.module("@/lib/db/sessions", () => ({
  getSessionById: async () => structuredClone(row),
  getChatsBySessionId: activeChats,
  deferBoxdLifecycleWhileStreamOwned: defer,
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
  activeChats.mockClear();
  verify.mockClear();
  defer.mockClear();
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

test("historical five-argument active-stream workflow retains its old durable branch", async () => {
  evaluate.mockImplementationOnce(async () => ({
    action: "skipped",
    reason: "active-workflow",
  }));
  const result = await sandboxLifecycleWorkflow(
    "session",
    "sandbox-created",
    lease,
    "standard",
    scope,
  );
  expect(result).toEqual({ skipped: true, reason: "active-workflow-deferred" });
  expect(activeChats).not.toHaveBeenCalled();
  expect(verify).not.toHaveBeenCalled();
  expect(defer).not.toHaveBeenCalled();
  expect(clear).toHaveBeenCalledTimes(1);
});

test("optional handoff releases only a positively observed and locked stream", async () => {
  evaluate.mockImplementationOnce(async () => ({
    action: "skipped",
    reason: "active-workflow",
  }));
  defer.mockImplementationOnce(async () => {
    row = { ...row, lifecycleRunId: null };
    return true;
  });
  const result = await sandboxLifecycleWorkflow(
    "session",
    "sandbox-created",
    lease,
    "standard",
    scope,
    "locked-stream-v1",
  );
  expect(result).toEqual({ skipped: true, reason: "active-workflow-deferred" });
  expect(verify).toHaveBeenCalledWith("wrun_fixture");
  expect(defer).toHaveBeenCalledWith("session", lease, scope, {
    chatId: "chat",
    streamId: "wrun_fixture",
  });
  expect(clear).not.toHaveBeenCalled();
});

test("unknown or lost live-stream witness keeps the lease for durable reevaluation", async () => {
  evaluate.mockImplementationOnce(async () => ({
    action: "skipped",
    reason: "active-workflow",
  }));
  evaluate.mockImplementationOnce(async () => {
    expect(row.lifecycleRunId).toBe(lease);
    return { action: "skipped", reason: "verified-delete-disabled" };
  });
  verify.mockImplementationOnce(async () => "unknown");
  await sandboxLifecycleWorkflow(
    "session",
    "sandbox-created",
    lease,
    "standard",
    scope,
    "locked-stream-v1",
  );
  expect(evaluate).toHaveBeenCalledTimes(2);
  expect(defer).not.toHaveBeenCalled();
});

test("stream completes between verification and transactional handoff; old owner reevaluates", async () => {
  evaluate.mockImplementationOnce(async () => ({
    action: "skipped",
    reason: "active-workflow",
  }));
  evaluate.mockImplementationOnce(async () => {
    expect(row.lifecycleRunId).toBe(lease);
    return { action: "skipped", reason: "verified-delete-disabled" };
  });
  defer.mockImplementationOnce(async () => false);
  await sandboxLifecycleWorkflow(
    "session",
    "sandbox-created",
    lease,
    "standard",
    scope,
    "locked-stream-v1",
  );
  expect(evaluate).toHaveBeenCalledTimes(2);
  expect(defer).toHaveBeenCalledTimes(1);
});

test("replacement owner is preserved after unsuccessful handoff", async () => {
  evaluate.mockImplementationOnce(async () => ({
    action: "skipped",
    reason: "active-workflow",
  }));
  defer.mockImplementationOnce(async () => {
    row = { ...row, lifecycleRunId: "new-lease" };
    return false;
  });
  const result = await sandboxLifecycleWorkflow(
    "session",
    "sandbox-created",
    lease,
    "standard",
    scope,
    "locked-stream-v1",
  );
  expect(result).toEqual({ skipped: true, reason: "run-replaced" });
  expect(row.lifecycleRunId).toBe("new-lease");
});
