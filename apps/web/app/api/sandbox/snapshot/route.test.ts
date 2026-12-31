import { beforeEach, describe, expect, mock, test } from "bun:test";
import * as realLibSessionContext from "@/app/api/sessions/_lib/session-context";
import * as realDbSessions from "@/lib/db/sessions";

mock.module("server-only", () => ({}));

type TestSandboxState = {
  type: "boxd";
  machineId?: string;
  machineName?: string;
  expiresAt?: number;
};

type TestSessionRecord = {
  id: string;
  userId: string;
  sandboxState: TestSandboxState | null;
  snapshotUrl: string | null;
  snapshotCreatedAt: Date | null;
  snapshotSizeBytes: number | null;
  lifecycleVersion: number;
  lifecycleRunId: string | null;
  sandboxProvisioningRunId: string | null;
  lifecycleState: string | null;
  sandboxExpiresAt: Date | null;
  hibernateAfter: Date | null;
  lastActivityAt: Date | null;
};

const connectCalls: Array<{
  state: Record<string, unknown>;
  options: Record<string, unknown> | undefined;
}> = [];
const updateCalls: Array<Record<string, unknown>> = [];
const kickCalls: Array<{ sessionId: string; reason: string }> = [];

let stopCallCount = 0;
let cleanupResult: boolean | Error = true;
const cleanupCalls: string[] = [];
mock.module("@/lib/sandbox/verified-boxd-cleanup", () => ({
  cleanupBoxdWorkspace: async (sessionId: string) => {
    cleanupCalls.push(sessionId);
    if (cleanupResult instanceof Error) throw cleanupResult;
    if (cleanupResult)
      sessionRecord = {
        ...sessionRecord,
        sandboxState: { type: "boxd" },
        snapshotUrl: "r2:workspace/verified/archive.tar.gz",
        lifecycleState: "hibernated",
      };
    return cleanupResult;
  },
}));
let connectSandboxResumeError: Error | null = null;
let changeLeaseOnConnect: Partial<TestSessionRecord> | null = null;
let sessionRecord: TestSessionRecord;

mock.module("@/app/api/sessions/_lib/session-context", () => ({
  ...realLibSessionContext,
  requireAuthenticatedUser: async () => ({
    ok: true as const,
    userId: "user-1",
  }),
  requireOwnedSession: async () => ({ ok: true as const, sessionRecord }),
  requireOwnedSessionWithSandboxGuard: async ({
    sandboxGuard,
  }: {
    sandboxGuard: (state: TestSandboxState | null) => boolean;
  }) =>
    sandboxGuard(sessionRecord.sandboxState)
      ? ({ ok: true as const, sessionRecord } as const)
      : ({
          ok: false as const,
          response: Response.json(
            { error: "Sandbox not initialized" },
            { status: 400 },
          ),
        } as const),
}));

mock.module("@/lib/db/sessions", () => ({
  ...realDbSessions,
  getChatsBySessionId: async () => [],
  getSessionById: async () => sessionRecord,
  publishSnapshotRestoreIfUnchanged: async (
    expected: TestSessionRecord,
    patch: Record<string, unknown>,
    options?: { requireUnclaimed?: boolean },
  ) => {
    if (
      sessionRecord.lifecycleVersion !== expected.lifecycleVersion ||
      sessionRecord.lifecycleRunId !== expected.lifecycleRunId ||
      sessionRecord.lifecycleRunId?.startsWith("verified-cleanup:delete:") ||
      sessionRecord.sandboxProvisioningRunId !==
        expected.sandboxProvisioningRunId ||
      sessionRecord.lifecycleState !== expected.lifecycleState ||
      sessionRecord.userId !== expected.userId ||
      sessionRecord.snapshotUrl !== expected.snapshotUrl ||
      sessionRecord.snapshotCreatedAt?.getTime() !==
        expected.snapshotCreatedAt?.getTime() ||
      sessionRecord.snapshotSizeBytes !== expected.snapshotSizeBytes ||
      JSON.stringify(sessionRecord.sandboxState) !==
        JSON.stringify(expected.sandboxState) ||
      (options?.requireUnclaimed &&
        (expected.lifecycleRunId !== null ||
          expected.sandboxProvisioningRunId !== null))
    )
      return undefined;
    updateCalls.push(patch);
    sessionRecord = { ...sessionRecord, ...patch };
    return sessionRecord;
  },
  updateSession: async (_sessionId: string, patch: Record<string, unknown>) => {
    updateCalls.push(patch);
    sessionRecord = {
      ...sessionRecord,
      ...(patch as Partial<TestSessionRecord>),
    };
    return sessionRecord;
  },
}));

mock.module("@/lib/sandbox/lifecycle-kick", () => ({
  kickSandboxLifecycleWorkflow: (input: {
    sessionId: string;
    reason: string;
  }) => {
    kickCalls.push(input);
  },
}));

mock.module("@entry-agents/sandbox", () => ({
  connectSandbox: async (
    stateOrConfig: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => {
    const state =
      (stateOrConfig.state as Record<string, unknown> | undefined) ??
      stateOrConfig;
    const effectiveOptions =
      (stateOrConfig.options as Record<string, unknown> | undefined) ?? options;
    connectCalls.push({ state, options: effectiveOptions });
    if (changeLeaseOnConnect)
      sessionRecord = { ...sessionRecord, ...changeLeaseOnConnect };

    if (connectSandboxResumeError && effectiveOptions?.resume === true) {
      throw connectSandboxResumeError;
    }

    const machineId =
      typeof state.machineId === "string" ? state.machineId : "bx_123";
    const machineName =
      typeof state.machineName === "string"
        ? state.machineName
        : "entry-session-1";

    return {
      id: "runtime-1",
      expiresAt: Date.now() + 120_000,
      workingDirectory: "/workspace",
      stop: async () => {
        stopCallCount += 1;
      },
      getState: () => ({
        type: "boxd" as const,
        machineId,
        machineName,
        expiresAt: Date.now() + 120_000,
      }),
    };
  },
}));

const routeModulePromise = import("./route");

function makeSessionRecord(
  overrides: Partial<TestSessionRecord> = {},
): TestSessionRecord {
  return {
    id: "session-1",
    userId: "user-1",
    sandboxState: {
      type: "boxd",
      machineId: "bx_123",
      machineName: "entry-session-1",
    },
    snapshotUrl: null,
    snapshotCreatedAt: null,
    snapshotSizeBytes: null,
    lifecycleVersion: 2,
    lifecycleRunId: null,
    sandboxProvisioningRunId: null,
    lifecycleState: "active",
    sandboxExpiresAt: new Date(Date.now() + 60_000),
    hibernateAfter: new Date(Date.now() + 30_000),
    lastActivityAt: new Date(),
    ...overrides,
  };
}

describe("/api/sandbox/snapshot", () => {
  test("reserved personal VM cannot fall through to global-root pause or name-only restore", async () => {
    const { PUT, POST } = await import("./route");
    sessionRecord.sandboxState = {
      type: "boxd",
      machineId: "fixture",
      machineName: "fixture",
      personalWorkspace: null,
    } as TestSandboxState;
    for (const method of ["PUT", "POST"]) {
      const result = await (method === "PUT" ? PUT : POST)(
        new Request("http://localhost/api/sandbox/snapshot", {
          method,
          body: JSON.stringify({ sessionId: sessionRecord.id }),
        }),
      );
      expect(result.status).toBe(409);
      expect((await result.json()).code).toBe("WORKSPACE_RECOVERY_REQUIRED");
    }
    expect(connectCalls).toHaveLength(0);
    expect(updateCalls).toHaveLength(0);
    expect(cleanupCalls).toHaveLength(0);
    expect(kickCalls).toHaveLength(0);
    expect(stopCallCount).toBe(0);
  });

  beforeEach(() => {
    connectCalls.length = 0;
    updateCalls.length = 0;
    kickCalls.length = 0;
    stopCallCount = 0;
    cleanupCalls.length = 0;
    cleanupResult = true;
    connectSandboxResumeError = null;
    changeLeaseOnConnect = null;
    sessionRecord = makeSessionRecord();
  });

  test("POST returns the verified backup and never stops Boxd directly", async () => {
    const { POST } = await routeModulePromise;
    const response = await POST(
      new Request("http://localhost/api/sandbox/snapshot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "session-1" }),
      }),
    );
    expect(response.ok).toBe(true);
    expect(await response.json()).toMatchObject({
      snapshotId: "r2:workspace/verified/archive.tar.gz",
    });
    expect(cleanupCalls).toEqual(["session-1"]);
    expect(connectCalls).toHaveLength(0);
    expect(stopCallCount).toBe(0);
    expect(updateCalls).toHaveLength(0);
  });

  test("PUT does not race a workspace backup already in progress", async () => {
    const { PUT } = await routeModulePromise;
    sessionRecord = makeSessionRecord({ lifecycleState: "hibernating" });
    const response = await PUT(
      new Request("http://localhost/api/sandbox/snapshot", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "session-1" }),
      }),
    );
    expect(response.status).toBe(409);
    expect(connectCalls).toHaveLength(0);
    expect(updateCalls).toHaveLength(0);
  });

  test.each([
    [false, 409],
    [new Error("Backup verification failed"), 503],
  ] as const)(
    "POST retains workspace handle on cleanup %p",
    async (failure, status) => {
      cleanupResult = failure;
      const { POST } = await routeModulePromise;
      const response = await POST(
        new Request("http://localhost/api/sandbox/snapshot", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: "session-1" }),
        }),
      );
      expect(response.status).toBe(status);
      expect(cleanupCalls).toEqual(["session-1"]);
      expect(connectCalls).toHaveLength(0);
      expect(stopCallCount).toBe(0);
      expect(updateCalls).toHaveLength(0);
      expect(sessionRecord.sandboxState).toMatchObject({ machineId: "bx_123" });
    },
  );

  test("PUT resumes an existing named persistent sandbox", async () => {
    const { PUT } = await routeModulePromise;

    sessionRecord = makeSessionRecord({
      sandboxState: {
        type: "boxd",
        machineId: "bx_123",
        machineName: "entry-session-1",
      },
      lifecycleState: "hibernated",
      sandboxExpiresAt: null,
      hibernateAfter: null,
    });

    const response = await PUT(
      new Request("http://localhost/api/sandbox/snapshot", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "session-1" }),
      }),
    );

    expect(response.ok).toBe(true);
    expect(connectCalls[0]).toMatchObject({
      state: {
        type: "boxd",
      },
      options: {
        resume: true,
        createIfMissing: false,
      },
    });
    expect(updateCalls[0]).toEqual(
      expect.objectContaining({
        sandboxState: expect.objectContaining({
          type: "boxd",
          machineId: "bx_123",
        }),
        lifecycleVersion: 3,
      }),
    );
    expect(kickCalls).toEqual([
      { sessionId: "session-1", reason: "snapshot-restored" },
    ]);
  });

  test("PUT retains persistent sandbox handle after a 404", async () => {
    const { PUT } = await routeModulePromise;

    sessionRecord = makeSessionRecord({
      sandboxState: {
        type: "boxd",
        machineId: "bx_123",
        machineName: "entry-session-1",
      },
      snapshotUrl: null,
      lifecycleState: "hibernated",
      sandboxExpiresAt: null,
      hibernateAfter: null,
    });
    connectSandboxResumeError = new Error("Status code 404 is not ok");

    const response = await PUT(
      new Request("http://localhost/api/sandbox/snapshot", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "session-1" }),
      }),
    );
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(409);
    expect(payload.error).toContain("Saved sandbox is no longer available");
    expect(updateCalls).toHaveLength(0);
    expect(sessionRecord.sandboxState?.machineId).toBe("bx_123");
  });

  test("PUT retains dead-snapshot handle after a 400 'no snapshot available' resume", async () => {
    const { PUT } = await routeModulePromise;

    sessionRecord = makeSessionRecord({
      sandboxState: {
        type: "boxd",
        machineId: "bx_123",
        machineName: "entry-session-1",
      },
      snapshotUrl: null,
      lifecycleState: "hibernated",
      sandboxExpiresAt: null,
      hibernateAfter: null,
    });
    connectSandboxResumeError = new Error(
      "Status code 400 is not ok: Cannot resume sandbox: no snapshot available.",
    );

    const response = await PUT(
      new Request("http://localhost/api/sandbox/snapshot", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "session-1" }),
      }),
    );
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(409);
    expect(payload.error).toContain("Saved sandbox is no longer available");
    expect(updateCalls).toHaveLength(0);
    expect(sessionRecord.sandboxState?.machineId).toBe("bx_123");
  });

  test("PUT refuses legacy pointer-only Boxd recovery without creating an empty VM", async () => {
    const { PUT } = await routeModulePromise;
    sessionRecord = makeSessionRecord({
      sandboxState: { type: "boxd" },
      snapshotUrl: "snap-legacy-1",
      lifecycleState: "hibernated",
    });
    const response = await PUT(
      new Request("http://localhost/api/sandbox/snapshot", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "session-1" }),
      }),
    );
    expect(response.status).toBe(409);
    expect(connectCalls).toHaveLength(0);
    expect(updateCalls).toHaveLength(0);
    expect(sessionRecord.snapshotUrl).toBe("snap-legacy-1");
  });

  test("PUT retains backup and never falls back to creating a VM after missing existing handle", async () => {
    const { PUT } = await routeModulePromise;
    sessionRecord = makeSessionRecord({
      snapshotUrl: "snap-legacy-1",
      lifecycleState: "hibernated",
    });
    connectSandboxResumeError = new Error("Status code 404 is not ok");
    const response = await PUT(
      new Request("http://localhost/api/sandbox/snapshot", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "session-1" }),
      }),
    );
    expect(response.status).toBe(409);
    expect(connectCalls).toHaveLength(1);
    expect(connectCalls[0]?.options?.createIfMissing).toBe(false);
    expect(updateCalls).toHaveLength(0);
    expect(sessionRecord.snapshotUrl).toBe("snap-legacy-1");
    expect(sessionRecord.sandboxState?.machineId).toBe("bx_123");
  });

  test("PUT preserves legacy backup on successful existing-machine attach", async () => {
    const { PUT } = await routeModulePromise;
    sessionRecord = makeSessionRecord({
      snapshotUrl: "snap-legacy-1",
      snapshotCreatedAt: new Date(1000),
      lifecycleState: "hibernated",
    });
    const response = await PUT(
      new Request("http://localhost/api/sandbox/snapshot", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "session-1" }),
      }),
    );
    expect(response.ok).toBe(true);
    expect(connectCalls[0]?.options?.createIfMissing).toBe(false);
    expect(sessionRecord.snapshotUrl).toBe("snap-legacy-1");
    expect(sessionRecord.snapshotCreatedAt?.getTime()).toBe(1000);
  });
  test("late lifecycle or provisioning claim or version blocks stale restored state publication", async () => {
    const { PUT } = await routeModulePromise;
    for (const patch of [
      { lifecycleRunId: "next-life" },
      { sandboxProvisioningRunId: "next-provision" },
      { lifecycleVersion: 3 },
      { snapshotCreatedAt: new Date(1234) },
      { snapshotSizeBytes: 42 },
      { lifecycleRunId: "verified-cleanup:delete:v2:late" },
    ]) {
      connectCalls.length = 0;
      updateCalls.length = 0;
      kickCalls.length = 0;
      sessionRecord = makeSessionRecord({
        lifecycleState: "hibernated",
        snapshotUrl: "backup",
      });
      changeLeaseOnConnect = patch;
      const response = await PUT(
        new Request("http://localhost/api/sandbox/snapshot", {
          method: "PUT",
          body: JSON.stringify({ sessionId: "session-1" }),
        }),
      );
      expect(response.status).toBe(409);
      expect(connectCalls).toHaveLength(1);
      expect(updateCalls).toHaveLength(0);
      expect(kickCalls).toHaveLength(0);
      expect(sessionRecord).toMatchObject(patch);
      expect(sessionRecord.snapshotUrl).toBe("backup");
    }
  });
  test("unchanged acknowledged destructive marker blocks restore before provider IO", async () => {
    const { PUT } = await routeModulePromise;
    sessionRecord = makeSessionRecord({
      lifecycleState: "hibernated",
      lifecycleRunId: "verified-cleanup:delete:v2:fixture",
      snapshotUrl: "backup",
    });
    const before = structuredClone(sessionRecord);
    const response = await PUT(
      new Request("http://localhost/api/sandbox/snapshot", {
        method: "PUT",
        body: JSON.stringify({ sessionId: "session-1" }),
      }),
    );
    expect(response.status).toBe(409);
    expect(connectCalls).toHaveLength(0);
    expect(updateCalls).toHaveLength(0);
    expect(kickCalls).toHaveLength(0);
    expect(sessionRecord).toEqual(before);
  });
  test("unchanged non-destructive lifecycle marker does not block ordinary restore", async () => {
    const { PUT } = await routeModulePromise;
    sessionRecord = makeSessionRecord({
      lifecycleState: "hibernated",
      lifecycleRunId: "lifecycle:healthy",
      snapshotUrl: "backup",
    });
    const response = await PUT(
      new Request("http://localhost/api/sandbox/snapshot", {
        method: "PUT",
        body: JSON.stringify({ sessionId: "session-1" }),
      }),
    );
    expect(response.status).toBe(200);
    expect(connectCalls).toHaveLength(1);
    expect(sessionRecord.lifecycleRunId).toBe("lifecycle:healthy");
  });
});
