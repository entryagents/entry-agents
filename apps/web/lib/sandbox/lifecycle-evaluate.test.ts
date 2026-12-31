import { beforeEach, describe, expect, mock, test } from "bun:test";
import { VerifiedDeleteDisabledError } from "./verified-cleanup-core";
import * as realSandbox from "@entry-agents/sandbox";

mock.module("server-only", () => ({}));

interface TestSessionRecord {
  id: string;
  userId?: string;
  lifecycleRunId?: string | null;
  lifecycleVersion?: number;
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
    type: "boxd" | "modal" | "novita";
    machineId?: string;
    machineName?: string;
    sandboxId?: string;
    volumeName?: string;
    expiresAt: number;
  };
  hibernateAfter: Date | null;
  lastActivityAt: Date | null;
  sandboxExpiresAt: Date | null;
  updatedAt: Date;
}

let sessionRecord: TestSessionRecord | null = null;
let chatsInSession: Array<{ id: string; activeStreamId: string | null }> = [];

const stopSpy = mock(async () => undefined);

const spies = {
  getChatsBySessionId: mock(
    async (_sessionId: string, _options?: { activeStreamsOnly: true }) =>
      chatsInSession as never,
  ),
  getSessionById: mock(async (_sessionId: string) => sessionRecord as never),
  updateSession: mock(
    async (_sessionId: string, patch: Record<string, unknown>) => patch,
  ),
  compareAndSetChatActiveStreamId: mock(async () => true),
  connectSandbox: mock(async () => ({
    stop: stopSpy,
  })),
  stop: stopSpy,
  cleanupBoxdWorkspace: mock(async (_sessionId: string) => true),
  verifyRunState: mock(async () => "alive" as const),
  sharedCandidateCurrent: mock(async () => false),
};

mock.module("@/lib/db/sessions", () => ({
  getChatsBySessionId: spies.getChatsBySessionId,
  getSessionById: spies.getSessionById,
  updateSession: spies.updateSession,
  compareAndSetChatActiveStreamId: spies.compareAndSetChatActiveStreamId,
}));

mock.module("@/lib/sandbox/verified-boxd-cleanup", () => ({
  cleanupBoxdWorkspace: spies.cleanupBoxdWorkspace,
}));

mock.module("./shared-terminal-lifecycle", () => ({
  isSharedTerminalLifecycleCandidateCurrent: spies.sharedCandidateCurrent,
}));

mock.module("@/lib/workflow-run-recovery", () => ({
  verifyRunState: spies.verifyRunState,
}));

mock.module("@entry-agents/sandbox", () => ({
  ...realSandbox,
  connectSandbox: spies.connectSandbox,
}));

mock.module("@/lib/billing/credit-ledger", () => ({
  getUserBillingState: async () => {
    throw new Error("fixture billing not configured");
  },
}));
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => false }));
mock.module("@/lib/billing/sandbox-policy-store", () => ({
  getSandboxPolicyConfig: async () => ({}),
}));
mock.module("@/lib/billing/sandbox-metering", () => ({
  evaluateTieredIdleDestroy: () => [],
}));
mock.module("@/lib/billing/sandbox-overflow-ledger", () => ({
  getUserSandboxUsageSummary: async () => ({}),
}));
const { evaluateSandboxLifecycle } = await import("./lifecycle");

function makeDueSession(): TestSessionRecord {
  const nowMs = Date.now();

  return {
    id: "session-1",
    status: "running",
    lifecycleState: "active",
    sandboxState: {
      type: "boxd",
      machineId: "machine-session-1",
      machineName: "entry-workspace-session-1",
      expiresAt: nowMs + 8 * 60_000,
    },
    hibernateAfter: new Date(nowMs - 1_000),
    lastActivityAt: new Date(nowMs - 60_000),
    sandboxExpiresAt: null,
    updatedAt: new Date(nowMs - 60_000),
  };
}

beforeEach(() => {
  sessionRecord = makeDueSession();
  chatsInSession = [];

  Object.values(spies).forEach((spy) => spy.mockClear());
});

describe("evaluateSandboxLifecycle", () => {
  test("skips hibernation whenever any chat still has an activeStreamId", async () => {
    chatsInSession = [{ id: "chat-1", activeStreamId: "wrun-running-1" }];

    const result = await evaluateSandboxLifecycle(
      "session-1",
      "status-check-overdue",
    );

    expect(result).toEqual({ action: "skipped", reason: "active-workflow" });
    expect(spies.getChatsBySessionId).toHaveBeenCalledWith("session-1", {
      activeStreamsOnly: true,
    });
    expect(spies.connectSandbox).not.toHaveBeenCalled();
    expect(spies.updateSession).not.toHaveBeenCalled();
    expect(spies.stop).not.toHaveBeenCalled();
  });

  test("busy Boxd cleanup claim defers hibernation without direct connection or mutation", async () => {
    spies.cleanupBoxdWorkspace.mockImplementationOnce(async () => false);
    const result = await evaluateSandboxLifecycle(
      "session-1",
      "status-check-overdue",
    );
    expect(result).toEqual({ action: "skipped", reason: "workspace-busy" });
    expect(spies.cleanupBoxdWorkspace).toHaveBeenCalledWith("session-1", {
      expectedMachineId: "machine-session-1",
    });
    expect(spies.connectSandbox).not.toHaveBeenCalled();
    expect(spies.updateSession).not.toHaveBeenCalled();
  });
  test("gate-off due Boxd lifecycle is a typed skip, not failure", async () => {
    spies.cleanupBoxdWorkspace.mockImplementationOnce(async () => {
      throw new VerifiedDeleteDisabledError();
    });
    expect(
      await evaluateSandboxLifecycle("session-1", "status-check-overdue"),
    ).toEqual({
      action: "skipped",
      reason: "verified-delete-disabled",
    });
    expect(spies.connectSandbox).not.toHaveBeenCalled();
    expect(spies.updateSession).not.toHaveBeenCalled();
    expect(spies.stop).not.toHaveBeenCalled();
  });

  test("real Boxd backup failure remains a failure", async () => {
    spies.cleanupBoxdWorkspace.mockImplementationOnce(async () => {
      throw new Error("R2 unavailable");
    });
    expect(
      await evaluateSandboxLifecycle("session-1", "status-check-overdue"),
    ).toEqual({
      action: "failed",
      reason: "R2 unavailable",
    });
    expect(spies.connectSandbox).not.toHaveBeenCalled();
    expect(spies.updateSession).not.toHaveBeenCalled();
  });

  test("scoped evaluator rejects a replacement reread before cleanup", async () => {
    sessionRecord = {
      ...sessionRecord!,
      userId: "owner",
      lifecycleRunId: "lifecycle-boxd-v2:fixture",
      lifecycleVersion: 5,
      sandboxState: {
        ...sessionRecord!.sandboxState,
        machineId: "replacement",
      },
    };
    expect(
      await evaluateSandboxLifecycle("session-1", "status-check-overdue", {
        userId: "owner",
        machineId: "machine-session-1",
        lifecycleVersion: 5,
        runId: "lifecycle-boxd-v2:fixture",
      }),
    ).toEqual({ action: "skipped", reason: "workspace-replaced" });
    expect(spies.cleanupBoxdWorkspace).not.toHaveBeenCalled();
    expect(spies.connectSandbox).not.toHaveBeenCalled();
    expect(spies.updateSession).not.toHaveBeenCalled();
  });
  test("scoped evaluator passes exact reread machine, owner, lease and version to cleanup", async () => {
    sessionRecord = {
      ...sessionRecord!,
      userId: "owner",
      lifecycleRunId: "lifecycle-boxd-v2:fixture",
      lifecycleVersion: 6,
    };
    // Avoid unneeded DB metering in this local fixture when user fields are set.
    expect(
      await evaluateSandboxLifecycle("session-1", "status-check-overdue", {
        userId: "owner",
        machineId: "machine-session-1",
        lifecycleVersion: 5,
        runId: "lifecycle-boxd-v2:fixture",
      }),
    ).toEqual({ action: "hibernated" });
    expect(spies.cleanupBoxdWorkspace).toHaveBeenCalledWith("session-1", {
      expectedMachineId: "machine-session-1",
      expectedLifecycle: {
        userId: "owner",
        runId: "lifecycle-boxd-v2:fixture",
        lifecycleVersion: 6,
      },
    });
  });
  test("immediate shared candidate needs fresh plan and consumer evidence", async () => {
    const runId = "lifecycle-boxd-v2:last-worker:fixture";
    sessionRecord = {
      ...sessionRecord!,
      userId: "owner",
      lifecycleRunId: runId,
      lifecycleVersion: 5,
      hibernateAfter: new Date(Date.now() + 60_000),
    };
    const scope = {
      userId: "owner",
      machineId: "machine-session-1",
      lifecycleVersion: 5,
      sharedTerminalActivity: [
        {
          id: "session-1",
          lifecycleVersion: 5,
          lastActivity: "fixture",
          deadline: "fixture",
        },
      ],
      runId,
    };
    expect(
      await evaluateSandboxLifecycle(
        "session-1",
        "shared-last-worker-finished",
        scope,
      ),
    ).toEqual({ action: "skipped", reason: "shared-terminal-candidate-stale" });
    expect(spies.cleanupBoxdWorkspace).not.toHaveBeenCalled();
    spies.sharedCandidateCurrent.mockResolvedValueOnce(true);
    expect(
      await evaluateSandboxLifecycle(
        "session-1",
        "shared-last-worker-finished",
        scope,
      ),
    ).toEqual({ action: "hibernated" });
    expect(spies.cleanupBoxdWorkspace).toHaveBeenCalledWith("session-1", {
      expectedMachineId: "machine-session-1",
      expectedLifecycle: {
        userId: "owner",
        runId,
        lifecycleVersion: 5,
        sharedTerminalActivity: scope.sharedTerminalActivity,
      },
    });
    expect(spies.connectSandbox).not.toHaveBeenCalled();
  });
  test("not-due Boxd workspace does not begin cleanup", async () => {
    sessionRecord = {
      ...sessionRecord!,
      hibernateAfter: new Date(Date.now() + 60_000),
    };
    expect(
      await evaluateSandboxLifecycle("session-1", "status-check-overdue"),
    ).toEqual({ action: "skipped", reason: "not-due-yet" });
    expect(spies.cleanupBoxdWorkspace).not.toHaveBeenCalled();
  });
  test("hibernation delegates entirely to verified Boxd cleanup", async () => {
    expect(
      await evaluateSandboxLifecycle("session-1", "status-check-overdue"),
    ).toEqual({ action: "hibernated" });
    expect(spies.cleanupBoxdWorkspace).toHaveBeenCalledWith("session-1", {
      expectedMachineId: "machine-session-1",
    });
    expect(spies.connectSandbox).not.toHaveBeenCalled();
    expect(spies.updateSession).not.toHaveBeenCalled();
  });
  test.each([
    {
      type: "modal" as const,
      sandboxId: "legacy-modal",
      volumeName: "legacy-volume",
      expiresAt: Date.now() + 600_000,
    },
    {
      type: "novita" as const,
      sandboxId: "legacy-novita",
      expiresAt: Date.now() + 600_000,
    },
  ])(
    "retired reference bypasses lifecycle billing, stop and clear (%o)",
    async (sandboxState) => {
      sessionRecord = { ...sessionRecord!, sandboxState };
      expect(
        await evaluateSandboxLifecycle("session-1", "status-check-overdue"),
      ).toEqual({ action: "skipped", reason: "retired-workspace-retained" });
      expect(spies.connectSandbox).not.toHaveBeenCalled();
      expect(spies.cleanupBoxdWorkspace).not.toHaveBeenCalled();
      expect(spies.updateSession).not.toHaveBeenCalled();
      expect(sessionRecord!.sandboxState).toEqual(sandboxState);
    },
  );
});
