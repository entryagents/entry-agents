import { beforeEach, expect, mock, test } from "bun:test";
import type { SandboxLifecycleEvaluationResult } from "@/lib/sandbox/lifecycle";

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
const sleepDelays: number[] = [];
const evaluate = mock(
  async (
    _sessionId?: string,
    _reason?: string,
    _scope?: typeof scope & { runId: string },
  ): Promise<SandboxLifecycleEvaluationResult> => ({
    action: "skipped" as const,
    reason: "verified-delete-disabled",
  }),
);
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
  sleep: async (until: Date) => {
    sleepDelays.push(until.getTime() - Date.now());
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
  sleepDelays.length = 0;
  evaluate.mockReset();
  evaluate.mockImplementation(async () => ({
    action: "skipped",
    reason: "verified-delete-disabled",
  }));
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

const busyResult = { action: "skipped", reason: "workspace-busy" } as const;
const busyRetryMode = "bounded-workspace-busy-v1";

test("legacy five-argument workload does not change its workspace-busy replay branch", async () => {
  evaluate.mockImplementationOnce(async () => busyResult);
  expect(
    await sandboxLifecycleWorkflow(
      "session",
      "turn-finished",
      lease,
      "standard",
      scope,
    ),
  ).toEqual({
    skipped: false,
    evaluation: busyResult,
  });
  expect(evaluate).toHaveBeenCalledTimes(1);
  expect(clear).toHaveBeenCalledTimes(1);
  expect(row.lifecycleRunId).toBeNull();
});

test("new scoped lifecycle keeps exact lease during a transient busy cleanup and retries", async () => {
  evaluate.mockImplementationOnce(async () => busyResult);
  evaluate.mockImplementationOnce(async () => {
    expect(row.lifecycleRunId).toBe(lease);
    return { action: "hibernated" };
  });
  expect(
    await sandboxLifecycleWorkflow(
      "session",
      "turn-finished",
      lease,
      "standard",
      scope,
      busyRetryMode,
    ),
  ).toEqual({
    skipped: false,
    evaluation: { action: "hibernated" },
  });
  expect(evaluate).toHaveBeenCalledTimes(2);
  expect(evaluate.mock.calls).toEqual([
    ["session", "turn-finished", { ...scope, runId: lease }],
    ["session", "turn-finished", { ...scope, runId: lease }],
  ]);
  expect(sleepDelays).toHaveLength(3);
  expect(sleepDelays[1]).toBeGreaterThanOrEqual(29900);
  expect(clear).toHaveBeenCalledTimes(1);
  expect(row.lifecycleRunId).toBeNull();
});

test("persistently busy cleanup has bounded exponential backoff and clears only its lease on exhaustion", async () => {
  evaluate.mockImplementation(async () => {
    expect(row.lifecycleRunId).toBe(lease);
    return busyResult;
  });
  expect(
    await sandboxLifecycleWorkflow(
      "session",
      "turn-finished",
      lease,
      "standard",
      scope,
      busyRetryMode,
    ),
  ).toEqual({
    skipped: true,
    reason: "workspace-busy-retry-limit",
  });
  expect(evaluate).toHaveBeenCalledTimes(5);
  expect(sleepDelays).toHaveLength(9);
  const backoffs = [
    sleepDelays[1]!,
    sleepDelays[3]!,
    sleepDelays[5]!,
    sleepDelays[7]!,
  ];
  for (const [i, delay] of [30000, 60000, 120000, 120000].entries()) {
    expect(backoffs[i]!).toBeGreaterThanOrEqual(delay - 100);
    expect(backoffs[i]!).toBeLessThanOrEqual(delay);
  }
  expect(clear).toHaveBeenCalledTimes(1);
  expect(row.lifecycleRunId).toBeNull();
});

test("workspace replaced during retry never evaluates the successor or clears its lease", async () => {
  evaluate.mockImplementationOnce(async () => busyResult);
  afterSleep = () => {
    if (sleepDelays.length === 2) {
      row = {
        ...row,
        lifecycleRunId: "successor",
        sandboxState: { type: "boxd", machineId: "successor-vm" },
      };
    }
  };
  const result = await sandboxLifecycleWorkflow(
    "session",
    "turn-finished",
    lease,
    "standard",
    scope,
    busyRetryMode,
  );
  expect(result).toEqual({ skipped: true, reason: "workspace-replaced" });
  expect(evaluate).toHaveBeenCalledTimes(1);
  expect(row.lifecycleRunId).toBe("successor");
  expect(clear).toHaveBeenCalledWith("session", lease);
});

test("new retry marker does not retry verified deletion disabled or activate stream handoff", async () => {
  expect(
    await sandboxLifecycleWorkflow(
      "session",
      "sandbox-created",
      lease,
      "standard",
      scope,
      busyRetryMode,
    ),
  ).toEqual({
    skipped: false,
    evaluation: { action: "skipped", reason: "verified-delete-disabled" },
  });
  expect(evaluate).toHaveBeenCalledTimes(1);
  expect(sleepDelays).toHaveLength(1);
  row.lifecycleRunId = lease;
  evaluate.mockImplementationOnce(async () => ({
    action: "skipped",
    reason: "active-workflow",
  }));
  expect(
    await sandboxLifecycleWorkflow(
      "session",
      "sandbox-created",
      lease,
      "standard",
      scope,
      busyRetryMode,
    ),
  ).toEqual({
    skipped: true,
    reason: "active-workflow-deferred",
  });
  expect(activeChats).not.toHaveBeenCalled();
  expect(defer).not.toHaveBeenCalled();
});

test("a gate refusal after transient busy stops retries without acquiring new authority", async () => {
  evaluate.mockImplementationOnce(async () => busyResult);
  expect(
    await sandboxLifecycleWorkflow(
      "session",
      "turn-finished",
      lease,
      "standard",
      scope,
      busyRetryMode,
    ),
  ).toEqual({
    skipped: false,
    evaluation: { action: "skipped", reason: "verified-delete-disabled" },
  });
  expect(evaluate).toHaveBeenCalledTimes(2);
  expect(sleepDelays).toHaveLength(3);
  expect(clear).toHaveBeenCalledTimes(1);
});
