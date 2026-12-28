import { beforeEach, describe, expect, mock, test } from "bun:test";
import { VerifiedDeleteDisabledError } from "./verified-cleanup-core";

mock.module("server-only", () => ({}));

const realSandbox = await import("@entry-agents/sandbox");

interface TestSessionRecord {
  id: string;
  userId: string;
  status: "running" | "archived";
  repoOwner: string | null;
  repoName: string | null;
  branch: string | null;
  cloneUrl: string | null;
  prNumber: number | null;
  prStatus: "open" | "merged" | "closed" | null;
  sandboxState:
    | {
        type: "modal";
        volumeName?: string;
        sandboxId?: string;
        expiresAt?: number;
      }
    | { type: "novita"; sandboxId: string; expiresAt?: number }
    | {
        type: "boxd";
        machineId: string;
        machineName: string;
        allocatedVcpus?: number;
      }
    | { type: "local" }
    | null;
  snapshotUrl: string | null;
  lifecycleState: "active" | "archived" | "failed" | null;
  lifecycleError: string | null;
  sandboxExpiresAt: Date | null;
  hibernateAfter: Date | null;
}

interface MockSandboxExecResult {
  success: boolean;
  stdout: string;
}

interface MockSandbox {
  workingDirectory: string;
  exec: (
    command: string,
    cwd: string,
    timeoutMs: number,
  ) => Promise<MockSandboxExecResult>;
  stop: () => Promise<void>;
  snapshot?: () => Promise<{ snapshotId: string }>;
}

type MockPullRequestStatusResult =
  | {
      success: true;
      status: "open" | "merged" | "closed";
    }
  | {
      success: false;
      error: string;
    };

type MockFindPullRequestResult =
  | {
      found: true;
      prNumber: number;
      prStatus: "open" | "merged" | "closed";
    }
  | {
      found: false;
      error?: string;
    };

let sessionRecord: TestSessionRecord | null = null;
let sandboxQueue: MockSandbox[] = [];
let siblingSessions: TestSessionRecord[] = [];

const spies = {
  getSessionById: mock(async (_sessionId: string) => {
    if (!sessionRecord) {
      return null;
    }

    return {
      ...sessionRecord,
      sandboxState: sessionRecord.sandboxState
        ? { ...sessionRecord.sandboxState }
        : null,
    };
  }),
  getSessionsByUserId: mock(async () => siblingSessions),
  updateSession: mock(
    async (_sessionId: string, patch: Record<string, unknown>) => {
      if (!sessionRecord) {
        return null;
      }

      sessionRecord = {
        ...sessionRecord,
        ...(patch as Partial<TestSessionRecord>),
      };

      return {
        ...sessionRecord,
        sandboxState: sessionRecord.sandboxState
          ? { ...sessionRecord.sandboxState }
          : null,
      };
    },
  ),
  connectSandbox: mock(async () => {
    const sandbox = sandboxQueue.shift();
    if (!sandbox) {
      throw new Error("sandbox connection failed");
    }

    return sandbox;
  }),
  getUserGitHubToken: mock(async () => "repo-token"),
  getPullRequestStatus: mock(
    async (): Promise<MockPullRequestStatusResult> => ({
      success: false,
      error: "Failed to get PR status",
    }),
  ),
  findPullRequest: mock(
    async (): Promise<MockFindPullRequestResult> => ({
      found: false,
    }),
  ),
  // archiveSession() now kicks the durable archive-sandbox-stop workflow
  // instead of taking a scheduleBackgroundWork callback (see
  // archive-sandbox-kick.ts). Tests below stub this out and instead call
  // the exported finalizeArchivedSessionSandboxInline() directly to
  // exercise the same finalization logic without needing the real
  // Workflow SDK runtime.
  kickArchiveSandboxStopWorkflow: mock(
    (_sessionId: string, _logPrefix: string) => {},
  ),
  deleteModalSessionVolume: mock(async (_volumeName: string) => {}),
  cleanupBoxdWorkspace: mock(
    async (_sessionId: string, _options?: { requireArchived?: boolean }) =>
      true,
  ),
};

mock.module("@/lib/db/sessions", () => ({
  getSessionById: spies.getSessionById,
  updateSession: spies.updateSession,
  getSessionsByUserId: spies.getSessionsByUserId,
}));

mock.module("@entry-agents/sandbox", () => ({
  ...realSandbox,
  connectSandbox: spies.connectSandbox,
}));

// Archive finalization reads billing/ownership to decide whether a legacy
// provider's runtime is shared. Keep that branch deterministic and offline.
mock.module("@/lib/db/users", () => ({
  isUserAdmin: async () => false,
}));
mock.module("@/lib/billing/credit-ledger", () => ({
  getUserBillingState: async () => null,
}));

mock.module("@/lib/sandbox/verified-boxd-cleanup", () => ({
  cleanupBoxdWorkspace: spies.cleanupBoxdWorkspace,
}));

mock.module("./modal-volume", () => ({
  deleteModalSessionVolume: spies.deleteModalSessionVolume,
}));

mock.module("@/lib/github/token", () => ({
  getUserGitHubToken: spies.getUserGitHubToken,
}));

mock.module("@/lib/github/pulls", () => ({
  getPullRequestStatus: spies.getPullRequestStatus,
  findPullRequest: spies.findPullRequest,
}));

mock.module("@/lib/sandbox/archive-sandbox-kick", () => ({
  kickArchiveSandboxStopWorkflow: spies.kickArchiveSandboxStopWorkflow,
}));

const archiveSessionModulePromise = import("./archive-session");

function makeSessionRecord(
  overrides: Partial<TestSessionRecord> = {},
): TestSessionRecord {
  return {
    id: "session-1",
    userId: "user-1",
    status: "running",
    repoOwner: "acme",
    repoName: "widgets",
    branch: "feature/session-1",
    cloneUrl: "https://github.com/acme/widgets.git",
    prNumber: 42,
    prStatus: "open",
    sandboxState: {
      type: "modal",
      volumeName: "entry-workspace-session-1",
      expiresAt: Date.now() + 60_000,
    },
    snapshotUrl: null,
    lifecycleState: "active",
    lifecycleError: null,
    sandboxExpiresAt: new Date("2025-01-01T00:00:00.000Z"),
    hibernateAfter: new Date("2025-01-01T00:10:00.000Z"),
    ...overrides,
  };
}

function createMockSandbox(overrides: Partial<MockSandbox> = {}): MockSandbox {
  return {
    workingDirectory: "/workspace",
    exec: async () => ({ success: true, stdout: "feature/session-1\n" }),
    stop: async () => {},
    ...overrides,
  };
}

beforeEach(() => {
  sessionRecord = makeSessionRecord();
  sandboxQueue = [];
  siblingSessions = [];
  Object.values(spies).forEach((spy) => spy.mockClear());

  spies.getUserGitHubToken.mockImplementation(async () => "repo-token");
  spies.getPullRequestStatus.mockImplementation(async () => ({
    success: false,
    error: "Failed to get PR status",
  }));
  spies.findPullRequest.mockImplementation(async () => ({
    found: false,
  }));
  // mockClear() above keeps any implementation a previous test installed,
  // so a volume-delete override has to be reset here or it leaks forward.
  spies.deleteModalSessionVolume.mockImplementation(async () => {});
  spies.cleanupBoxdWorkspace.mockImplementation(async () => true);
});

describe("archiveSession", () => {
  test("kicks the durable archive-sandbox-stop workflow on archive", async () => {
    const { archiveSession } = await archiveSessionModulePromise;

    const result = await archiveSession("session-1", {
      logPrefix: "[Test]",
    });

    expect(result.archiveTriggered).toBe(true);
    expect(spies.kickArchiveSandboxStopWorkflow).toHaveBeenCalledWith(
      "session-1",
      "[Test]",
    );
  });

  test("refreshes merged PR status before archiving", async () => {
    const { archiveSession } = await archiveSessionModulePromise;
    sessionRecord = makeSessionRecord({
      sandboxState: {
        type: "boxd",
        machineId: "known-machine",
        machineName: "entry-workspace",
      },
    });

    sandboxQueue = [createMockSandbox(), createMockSandbox()];
    spies.getPullRequestStatus.mockImplementation(async () => ({
      success: true,
      status: "merged",
    }));

    const result = await archiveSession("session-1", {
      logPrefix: "[Test]",
    });

    expect(result.archiveTriggered).toBe(true);

    const updateCalls = spies.updateSession.mock.calls as Array<
      [string, Record<string, unknown>]
    >;

    expect(updateCalls[0]?.[1]).toMatchObject({
      status: "archived",
      prStatus: "merged",
    });
    expect(spies.findPullRequest).not.toHaveBeenCalled();
    expect(sessionRecord?.prStatus).toBe("merged");
  });
});

describe("retired workspace references", () => {
  const retainedStates = [
    {
      type: "modal" as const,
      volumeName: "legacy-volume",
      expiresAt: Date.now() + 600_000,
    },
    {
      type: "modal" as const,
      sandboxId: "legacy-modal-id",
      expiresAt: Date.now() + 600_000,
    },
    {
      type: "novita" as const,
      sandboxId: "legacy-novita-id",
      expiresAt: Date.now() + 600_000,
    },
    { type: "modal" as const, volumeName: "legacy-volume-only" },
  ];
  const cases = retainedStates.flatMap((state) =>
    [null, "verified-snapshot-reference"].map((snapshotUrl) => ({
      state,
      snapshotUrl,
    })),
  );
  test.each(cases)(
    "archive guards preserve retired reference and snapshot (%o)",
    async ({ state, snapshotUrl }) => {
      const { archiveSession, finalizeArchivedSessionSandboxInline } =
        await archiveSessionModulePromise;
      const { archiveSandboxStopWorkflow } =
        await import("@/app/workflows/archive-sandbox-stop");
      sessionRecord = makeSessionRecord({ sandboxState: state, snapshotUrl });
      // Even an active sibling sharing the same handle must not cause detach.
      siblingSessions = [
        makeSessionRecord({ id: "sibling", sandboxState: state }),
      ];
      await archiveSession("session-1", { logPrefix: "[Test]" });
      expect(spies.connectSandbox).not.toHaveBeenCalled();
      const patchesBeforeFinalizers = spies.updateSession.mock.calls.length;
      await finalizeArchivedSessionSandboxInline("session-1", "[Test]");
      expect(await archiveSandboxStopWorkflow("session-1", "[Test]")).toEqual({
        action: "skipped",
        reason: "retired-workspace-retained",
      });
      expect(spies.connectSandbox).not.toHaveBeenCalled();
      expect(spies.deleteModalSessionVolume).not.toHaveBeenCalled();
      expect(spies.getSessionsByUserId).not.toHaveBeenCalled();
      expect(spies.updateSession.mock.calls.length).toBe(
        patchesBeforeFinalizers,
      );
      expect(sessionRecord?.sandboxState).toEqual(state);
      expect(sessionRecord?.snapshotUrl).toBe(snapshotUrl);
    },
  );
});

describe("finalizeArchivedSessionSandboxInline", () => {
  test("does not delete any volume for a sandbox without one", async () => {
    const { finalizeArchivedSessionSandboxInline } =
      await archiveSessionModulePromise;

    sessionRecord = makeSessionRecord({
      status: "archived",
      sandboxState: { type: "local" },
    });
    sandboxQueue = [createMockSandbox()];

    await finalizeArchivedSessionSandboxInline("session-1", "[Test]");

    expect(spies.deleteModalSessionVolume).not.toHaveBeenCalled();
  });
});

describe("archive Boxd verified cleanup ownership", () => {
  const machine = {
    type: "boxd" as const,
    machineId: "boxd-machine",
    machineName: "entry-workspace",
    allocatedVcpus: 4,
  };
  test.each([null, "verified-snapshot-reference"])(
    "failed verified cleanup retains exact Boxd reference and snapshot (%s)",
    async (snapshotUrl) => {
      const { finalizeArchivedSessionSandboxInline } =
        await archiveSessionModulePromise;
      sessionRecord = makeSessionRecord({
        status: "archived",
        lifecycleState: "archived",
        sandboxState: machine,
        snapshotUrl,
      });
      spies.cleanupBoxdWorkspace.mockImplementationOnce(async () => {
        // The verified cleanup transaction has already recorded its outcome.
        await spies.updateSession("session-1", {
          lifecycleState: "failed",
          lifecycleError: "Verified cleanup failed; machine handle retained",
        });
        throw new Error("R2 unavailable");
      });
      await finalizeArchivedSessionSandboxInline("session-1", "[Test]");
      expect(spies.cleanupBoxdWorkspace).toHaveBeenCalledWith("session-1", {
        requireArchived: true,
      });
      expect(spies.updateSession).toHaveBeenCalledTimes(1);
      expect(spies.connectSandbox).not.toHaveBeenCalled();
      expect(sessionRecord?.sandboxState).toEqual(machine);
      expect(sessionRecord?.snapshotUrl).toBe(snapshotUrl);
      expect(sessionRecord?.lifecycleState).toBe("failed");
      expect(sessionRecord?.lifecycleError).toBe(
        "Verified cleanup failed; machine handle retained",
      );
    },
  );
  test("disabled verified cleanup does not rewrite archived Boxd metadata", async () => {
    const { finalizeArchivedSessionSandboxInline } =
      await archiveSessionModulePromise;
    sessionRecord = makeSessionRecord({
      status: "archived",
      lifecycleState: "archived",
      sandboxState: machine,
    });
    spies.cleanupBoxdWorkspace.mockImplementationOnce(async () => {
      throw new Error("Verified VM deletion is disabled");
    });
    await finalizeArchivedSessionSandboxInline("session-1", "[Test]");
    expect(spies.updateSession).not.toHaveBeenCalled();
    expect(spies.cleanupBoxdWorkspace).toHaveBeenCalledTimes(1);
    expect(spies.connectSandbox).not.toHaveBeenCalled();
    expect(sessionRecord?.sandboxState).toEqual(machine);
  });
  test("gate-off archived Boxd is a terminal skip without clearing or retrying", async () => {
    const { archiveSandboxStopWorkflow } =
      await import("@/app/workflows/archive-sandbox-stop");
    const { finalizeArchivedSessionSandboxInline } =
      await archiveSessionModulePromise;
    sessionRecord = makeSessionRecord({
      status: "archived",
      sandboxState: machine,
      snapshotUrl: "legacy-snapshot",
    });
    spies.cleanupBoxdWorkspace.mockImplementation(async () => {
      throw new VerifiedDeleteDisabledError();
    });
    expect(await archiveSandboxStopWorkflow("session-1", "[Test]")).toEqual({
      action: "skipped",
      reason: "verified-delete-disabled",
    });
    await finalizeArchivedSessionSandboxInline("session-1", "[Test]");
    expect(spies.cleanupBoxdWorkspace).toHaveBeenCalledTimes(2);
    expect(spies.connectSandbox).not.toHaveBeenCalled();
    expect(spies.updateSession).not.toHaveBeenCalled();
    expect(sessionRecord?.sandboxState).toEqual(machine);
    expect(sessionRecord?.snapshotUrl).toBe("legacy-snapshot");
  });

  test("durable archive delegates to verified cleanup and retries failures without fallback clearing", async () => {
    const { archiveSandboxStopWorkflow } =
      await import("@/app/workflows/archive-sandbox-stop");
    sessionRecord = makeSessionRecord({
      status: "archived",
      sandboxState: machine,
      snapshotUrl: "verified-snapshot-reference",
    });
    spies.cleanupBoxdWorkspace.mockImplementationOnce(async () => {
      throw new Error("R2 unavailable");
    });
    await expect(
      archiveSandboxStopWorkflow("session-1", "[Test]"),
    ).rejects.toThrow("R2 unavailable");
    expect(spies.cleanupBoxdWorkspace).toHaveBeenCalledWith("session-1", {
      requireArchived: true,
    });
    expect(spies.updateSession).not.toHaveBeenCalled();
    expect(spies.connectSandbox).not.toHaveBeenCalled();
    expect(sessionRecord?.sandboxState).toEqual(machine);
    expect(sessionRecord?.snapshotUrl).toBe("verified-snapshot-reference");
  });
  test("a shared active sibling leaves cleanup busy and does not detach the reference", async () => {
    const { finalizeArchivedSessionSandboxInline } =
      await archiveSessionModulePromise;
    const { archiveSandboxStopWorkflow } =
      await import("@/app/workflows/archive-sandbox-stop");
    sessionRecord = makeSessionRecord({
      status: "archived",
      sandboxState: machine,
      snapshotUrl: "verified-snapshot-reference",
    });
    siblingSessions = [
      makeSessionRecord({ id: "sibling", sandboxState: machine }),
    ];
    // The shared-group claim refused destructive cleanup because the sibling is active.
    spies.cleanupBoxdWorkspace.mockImplementation(async () => false);
    await finalizeArchivedSessionSandboxInline("session-1", "[Test]");
    expect(await archiveSandboxStopWorkflow("session-1", "[Test]")).toEqual({
      action: "skipped",
      reason: "workspace-busy",
    });
    expect(spies.cleanupBoxdWorkspace).toHaveBeenCalledTimes(2);
    expect(spies.getSessionsByUserId).not.toHaveBeenCalled();
    expect(spies.updateSession).not.toHaveBeenCalled();
    expect(spies.connectSandbox).not.toHaveBeenCalled();
    expect(sessionRecord?.sandboxState).toEqual(machine);
    expect(sessionRecord?.snapshotUrl).toBe("verified-snapshot-reference");
    expect(siblingSessions[0]?.sandboxState).toEqual(machine);
  });
  test("successful verified cleanup remains exclusively responsible for deletion and backup metadata", async () => {
    const { finalizeArchivedSessionSandboxInline } =
      await archiveSessionModulePromise;
    const { archiveSandboxStopWorkflow } =
      await import("@/app/workflows/archive-sandbox-stop");
    sessionRecord = makeSessionRecord({
      status: "archived",
      sandboxState: machine,
      snapshotUrl: "verified-snapshot-reference",
    });
    await finalizeArchivedSessionSandboxInline("session-1", "[Test]");
    expect(await archiveSandboxStopWorkflow("session-1", "[Test]")).toEqual({
      action: "stopped",
    });
    expect(spies.cleanupBoxdWorkspace).toHaveBeenCalledTimes(2);
    expect(spies.updateSession).not.toHaveBeenCalled();
    expect(spies.connectSandbox).not.toHaveBeenCalled();
  });
});
