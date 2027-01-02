import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

mock.module("server-only", () => ({}));

type TestSessionRecord = {
  id: string;
  userId: string;
  lifecycleVersion: number;
  status: "running" | "completed" | "failed" | "archived";
  lifecycleState:
    | "provisioning"
    | "active"
    | "hibernating"
    | "hibernated"
    | "restoring"
    | "archived"
    | "failed";
  sandboxState: {
    type: "boxd" | "modal" | "local";
    machineId?: string;
    volumeName?: string;
    expiresAt?: number;
  } | null;
  lifecycleRunId: string | null;
};

let sessionRecord: TestSessionRecord | null = null;
const scheduledCallbacks: Array<() => Promise<void>> = [];

const spies = {
  start: mock(async () => ({ runId: "workflow-run-1" })),
  getHookByToken: mock(
    async (
      _token: string,
    ): Promise<{ token: string; runId: string; metadata: unknown }> => {
      throw new Error("not found");
    },
  ),
  clearSessionLifecycleRunIdIfOwned: mock(
    async (_sessionId: string, runId: string) => {
      if (sessionRecord?.lifecycleRunId !== runId) return false;
      sessionRecord = { ...sessionRecord, lifecycleRunId: null };
      return true;
    },
  ),
  claimSessionLifecycleRunId: mock(async (sessionId: string, runId: string) => {
    if (
      !sessionRecord ||
      sessionRecord.id !== sessionId ||
      sessionRecord.lifecycleRunId !== null
    ) {
      return false;
    }

    sessionRecord = {
      ...sessionRecord,
      lifecycleRunId: runId,
    };
    return true;
  }),
  getSessionById: mock(async () =>
    sessionRecord
      ? {
          ...sessionRecord,
          sandboxState: sessionRecord.sandboxState
            ? { ...sessionRecord.sandboxState }
            : null,
        }
      : null,
  ),
  updateSession: mock(
    async (_sessionId: string, patch: Record<string, unknown>) => {
      if (!sessionRecord) {
        return null;
      }

      sessionRecord = {
        ...sessionRecord,
        ...patch,
      } as TestSessionRecord;
      return sessionRecord;
    },
  ),
  evaluateSandboxLifecycle: mock(async () => ({ action: "skipped" as const })),
  getLifecycleDueAtMs: mock(() => Date.now()),
  canOperateOnSandbox: mock(() => true),
};

const realUtils = await import("./utils");
const sandboxLifecycleWorkflow = Symbol("sandboxLifecycleWorkflow");

mock.module("workflow/api", () => ({
  start: spies.start,
  getHookByToken: spies.getHookByToken,
}));

mock.module("@/app/workflows/sandbox-lifecycle", () => ({
  sandboxLifecycleWorkflow,
}));

mock.module("@/lib/db/sessions", () => ({
  claimSessionLifecycleRunId: spies.claimSessionLifecycleRunId,
  clearSessionLifecycleRunIdIfOwned: spies.clearSessionLifecycleRunIdIfOwned,
  getSessionById: spies.getSessionById,
  updateSession: spies.updateSession,
}));

mock.module("./lifecycle", () => ({
  evaluateSandboxLifecycle: spies.evaluateSandboxLifecycle,
  getLifecycleDueAtMs: spies.getLifecycleDueAtMs,
}));

mock.module("./utils", () => ({
  ...realUtils,
  canOperateOnSandbox: spies.canOperateOnSandbox,
}));

const lifecycleKickModulePromise = import("./lifecycle-kick");

const originalConsoleError = console.error;
const originalConsoleLog = console.log;
const consoleErrorSpy = mock(() => {});
const consoleLogSpy = mock(() => {});

afterAll(() => {
  console.error = originalConsoleError;
  console.log = originalConsoleLog;
});

describe("kickSandboxLifecycleWorkflow", () => {
  beforeEach(() => {
    sessionRecord = {
      id: "session-1",
      userId: "user-1",
      lifecycleVersion: 5,
      status: "running",
      lifecycleState: "active",
      sandboxState: {
        type: "boxd",
        machineId: "entry-workspace-session-1",
      },
      lifecycleRunId: null,
    };
    scheduledCallbacks.length = 0;
    Object.values(spies).forEach((spy) => spy.mockClear());
    consoleErrorSpy.mockClear();
    consoleLogSpy.mockClear();
    console.error = consoleErrorSpy as typeof console.error;
    console.log = consoleLogSpy as typeof console.log;
  });

  test("claims the lifecycle lease before starting so overlapping kicks only start one workflow", async () => {
    const { kickSandboxLifecycleWorkflow } = await lifecycleKickModulePromise;

    const scheduleBackgroundWork = (callback: () => Promise<void>) => {
      scheduledCallbacks.push(callback);
    };

    kickSandboxLifecycleWorkflow({
      sessionId: "session-1",
      reason: "sandbox-created",
      scheduleBackgroundWork,
    });
    kickSandboxLifecycleWorkflow({
      sessionId: "session-1",
      reason: "sandbox-created",
      scheduleBackgroundWork,
    });

    expect(scheduledCallbacks).toHaveLength(2);

    await Promise.all(scheduledCallbacks.map((callback) => callback()));

    expect(spies.claimSessionLifecycleRunId).toHaveBeenCalledTimes(2);
    expect(spies.start).toHaveBeenCalledTimes(1);
    expect(spies.evaluateSandboxLifecycle).not.toHaveBeenCalled();

    const startCalls = spies.start.mock.calls as unknown as Array<
      [unknown, [string, string, string, string, unknown?, string?]]
    >;
    const startArgs = startCalls[0];
    expect(startArgs?.[0]).toBe(sandboxLifecycleWorkflow);
    expect(startArgs?.[1]?.[0]).toBe("session-1");
    expect(startArgs?.[1]?.[1]).toBe("sandbox-created");
    expect(startArgs?.[1]?.[3]).toBe(
      process.env.OPEN_AGENTS_RESOURCE_PROFILE === "hobby"
        ? "hobby"
        : "standard",
    );
    expect(startArgs?.[1]?.[4]).toEqual({
      userId: "user-1",
      machineId: "entry-workspace-session-1",
      lifecycleVersion: 5,
    });
    expect(startArgs?.[1]?.[5]).toBe("bounded-workspace-busy-v1");
    expect(sessionRecord?.lifecycleRunId).not.toBeNull();
  });

  test("retired workspace never claims or starts a lifecycle run", async () => {
    sessionRecord = {
      ...sessionRecord!,
      sandboxState: {
        type: "modal",
        volumeName: "retained-volume",
        expiresAt: Date.now() + 600_000,
      },
    };
    const { kickSandboxLifecycleWorkflow } = await lifecycleKickModulePromise;
    kickSandboxLifecycleWorkflow({
      sessionId: "session-1",
      reason: "status-check-overdue",
      scheduleBackgroundWork: (callback) => {
        scheduledCallbacks.push(callback);
      },
    });
    await scheduledCallbacks[0]?.();
    expect(spies.claimSessionLifecycleRunId).not.toHaveBeenCalled();
    expect(spies.start).not.toHaveBeenCalled();
    expect(spies.evaluateSandboxLifecycle).not.toHaveBeenCalled();
  });

  test("gate-off overdue Boxd with no lease is classified retained, not hot kicked", async () => {
    const { runKickSandboxLifecycleWorkflow } =
      await lifecycleKickModulePromise;
    for (let i = 0; i < 3; i++)
      await runKickSandboxLifecycleWorkflow({
        sessionId: "session-1",
        reason: "status-check-overdue",
      });
    expect(spies.claimSessionLifecycleRunId).not.toHaveBeenCalled();
    expect(spies.start).not.toHaveBeenCalled();
    expect(spies.evaluateSandboxLifecycle).not.toHaveBeenCalled();
    expect(sessionRecord?.lifecycleRunId).toBeNull();
  });

  test("awaited owned kick does not complete before the durable SDK start", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    spies.start.mockImplementationOnce(async () => {
      await pending;
      return { runId: "workflow-run-1" };
    });
    const { kickSandboxLifecycleWorkflow } = await lifecycleKickModulePromise;
    let completed = false;
    const task = kickSandboxLifecycleWorkflow({
      sessionId: "session-1",
      reason: "sandbox-created",
    }).then(() => {
      completed = true;
    });
    await Bun.sleep(1);
    expect(spies.start).toHaveBeenCalledTimes(1);
    expect(completed).toBe(false);
    expect(sessionRecord?.lifecycleRunId).not.toBeNull();
    release();
    await task;
    expect(completed).toBe(true);
  });

  test("ambiguous Boxd start retains exact lease without fallback or overdue retry", async () => {
    spies.start.mockImplementationOnce(async () => {
      throw new Error("workflow ACK unknown");
    });
    const { runKickSandboxLifecycleWorkflow } =
      await lifecycleKickModulePromise;
    await runKickSandboxLifecycleWorkflow({
      sessionId: "session-1",
      reason: "sandbox-created",
    });
    const lease = sessionRecord?.lifecycleRunId;
    expect(lease).toStartWith("lifecycle-boxd-v2:");
    expect(spies.getHookByToken).toHaveBeenCalledWith(lease);
    expect(spies.start).toHaveBeenCalledTimes(1);
    expect(spies.evaluateSandboxLifecycle).not.toHaveBeenCalled();
    spies.getLifecycleDueAtMs.mockReturnValueOnce(Date.now() - 86400000);
    await runKickSandboxLifecycleWorkflow({
      sessionId: "session-1",
      reason: "turn-finished",
    });
    expect(spies.start).toHaveBeenCalledTimes(1);
    expect(sessionRecord?.lifecycleRunId).toBe(lease);
    expect(spies.clearSessionLifecycleRunIdIfOwned).not.toHaveBeenCalled();
  });

  test("lost Boxd SDK ACK can observe only exact same retained start", async () => {
    spies.start.mockImplementationOnce(async () => {
      throw new Error("ACK lost");
    });
    spies.getHookByToken.mockImplementationOnce(async (token) => ({
      token,
      runId: "workflow-run-1",
      metadata: {
        version: 1,
        sessionId: "session-1",
        reason: "sandbox-created",
        lease: token,
        userId: "user-1",
        machineId: "entry-workspace-session-1",
        lifecycleVersion: 5,
      },
    }));
    const { runKickSandboxLifecycleWorkflow } =
      await lifecycleKickModulePromise;
    await runKickSandboxLifecycleWorkflow({
      sessionId: "session-1",
      reason: "sandbox-created",
    });
    const lease = sessionRecord?.lifecycleRunId;
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining("Confirmed retained workflow start"),
    );
    expect(spies.evaluateSandboxLifecycle).not.toHaveBeenCalled();
    await runKickSandboxLifecycleWorkflow({
      sessionId: "session-1",
      reason: "turn-finished",
    });
    expect(spies.start).toHaveBeenCalledTimes(1);
    expect(sessionRecord?.lifecycleRunId).toBe(lease);
  });

  test("retired active stale lifecycle marker is retained before any clear or start", async () => {
    sessionRecord = {
      ...sessionRecord!,
      sandboxState: { type: "modal", volumeName: "retained-volume" },
      lifecycleRunId: "legacy-retained",
    };
    spies.getLifecycleDueAtMs.mockReturnValueOnce(0);
    const { runKickSandboxLifecycleWorkflow } =
      await lifecycleKickModulePromise;
    await runKickSandboxLifecycleWorkflow({
      sessionId: "session-1",
      reason: "turn-finished",
    });
    expect(sessionRecord.lifecycleRunId).toBe("legacy-retained");
    expect(spies.clearSessionLifecycleRunIdIfOwned).not.toHaveBeenCalled();
    expect(spies.start).not.toHaveBeenCalled();
    expect(spies.evaluateSandboxLifecycle).not.toHaveBeenCalled();
  });

  test("legacy non-Boxd start failure retains existing inline fallback semantics", async () => {
    sessionRecord = {
      ...sessionRecord!,
      sandboxState: { type: "local", expiresAt: Date.now() + 600000 },
    };
    spies.start.mockImplementationOnce(async () => {
      throw new Error("workflow start failed");
    });
    const { runKickSandboxLifecycleWorkflow } =
      await lifecycleKickModulePromise;
    await runKickSandboxLifecycleWorkflow({
      sessionId: "session-1",
      reason: "sandbox-created",
    });
    expect(spies.start).toHaveBeenCalledTimes(1);
    expect(spies.evaluateSandboxLifecycle).toHaveBeenCalledTimes(1);
    expect(spies.clearSessionLifecycleRunIdIfOwned).toHaveBeenCalledTimes(1);
    expect(sessionRecord?.lifecycleRunId).toBeNull();
  });
});
