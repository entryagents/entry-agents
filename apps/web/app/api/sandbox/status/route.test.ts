import { beforeEach, describe, expect, mock, test } from "bun:test";
import * as realLibSessionContext from "@/app/api/sessions/_lib/session-context";
import * as realDbSessions from "@/lib/db/sessions";

mock.module("server-only", () => ({}));

interface KickCall {
  sessionId: string;
  reason: string;
}

const kickCalls: KickCall[] = [];
const updateCalls: Array<{
  sessionId: string;
  patch: Record<string, unknown>;
}> = [];

let sessionRecord: {
  id: string;
  userId: string;
  sandboxState: {
    type: "boxd" | "modal";
    machineId?: string;
    machineName?: string;
    volumeName?: string;
    expiresAt: number;
  };
  lifecycleState: "active" | "failed";
  lifecycleError: string | null;
  lifecycleVersion: number;
  hibernateAfter: Date | null;
  sandboxExpiresAt: Date | null;
  snapshotUrl: string | null;
  lastActivityAt: Date | null;
  updatedAt: Date;
};

mock.module("@/app/api/sessions/_lib/session-context", () => ({
  ...realLibSessionContext,
  requireAuthenticatedUser: async () => ({ ok: true, userId: "user-1" }),
  requireOwnedSession: async () => ({ ok: true, sessionRecord }),
}));

mock.module("@/lib/db/sessions", () => ({
  ...realDbSessions,
  getChatsBySessionId: async () => [],
  getSessionById: async () => sessionRecord,
  updateSession: async (sessionId: string, patch: Record<string, unknown>) => {
    updateCalls.push({ sessionId, patch });
    sessionRecord = {
      ...sessionRecord,
      ...patch,
    } as typeof sessionRecord;
    return sessionRecord;
  },
}));

mock.module("@/lib/sandbox/lifecycle", () => ({
  getLifecycleDueAtMs: (source: {
    hibernateAfter: Date | null;
    lastActivityAt: Date | null;
    sandboxExpiresAt: Date | null;
    updatedAt: Date;
  }) => {
    if (source.hibernateAfter) {
      return source.hibernateAfter.getTime();
    }
    return source.updatedAt.getTime();
  },
  getSandboxExpiresAtDate: (
    state: { expiresAt?: unknown } | null | undefined,
  ) =>
    typeof state?.expiresAt === "number" ? new Date(state.expiresAt) : null,
}));

mock.module("@/lib/sandbox/lifecycle-kick", () => ({
  kickSandboxLifecycleWorkflow: (input: KickCall) => {
    kickCalls.push(input);
  },
}));

const routeModulePromise = import("./route");

describe("/api/sandbox/status lifecycle safety net", () => {
  beforeEach(() => {
    kickCalls.length = 0;
    updateCalls.length = 0;

    sessionRecord = {
      id: "session-1",
      userId: "user-1",
      sandboxState: {
        type: "boxd",
        machineId: "bx_123",
        machineName: "entry-session-1",
        expiresAt: Date.now() + 5 * 60_000,
      },
      lifecycleState: "active",
      lifecycleError: null,
      lifecycleVersion: 10,
      hibernateAfter: new Date(Date.now() - 2_000),
      sandboxExpiresAt: new Date(Date.now() + 5 * 60_000),
      snapshotUrl: null,
      lastActivityAt: new Date(Date.now() - 5_000),
      updatedAt: new Date(Date.now() - 5_000),
    };
  });

  test("retired Modal volume is not reported active or mistaken for a snapshot", async () => {
    const { GET } = await routeModulePromise;
    sessionRecord.sandboxState = {
      type: "modal",
      volumeName: "legacy-volume",
      expiresAt: Date.now() + 600_000,
    };
    const response = await GET(
      new Request("http://localhost/api/sandbox/status?sessionId=session-1"),
    );
    const payload = await response.json();
    expect(payload.status).toBe("no_sandbox");
    expect(payload.hasSnapshot).toBe(false);
    expect(payload.workspaceBackup.verification).toBe("none");
    expect(kickCalls).toHaveLength(0);
    expect(updateCalls).toHaveLength(0);
  });

  test("kicks overdue lifecycle immediately", async () => {
    const { GET } = await routeModulePromise;

    const response = await GET(
      new Request("http://localhost/api/sandbox/status?sessionId=session-1"),
    );
    const payload = (await response.json()) as {
      status: string;
      hasSnapshot: boolean;
    };

    expect(response.ok).toBe(true);
    expect(payload.status).toBe("active");
    expect(payload.hasSnapshot).toBe(false);
    expect(kickCalls.length).toBe(1);
    expect(kickCalls[0]).toEqual({
      sessionId: "session-1",
      reason: "status-check-overdue",
    });
    expect(updateCalls).toHaveLength(0);
  });

  test("a persisted runtime handle does not clear an unverified failed lifecycle", async () => {
    const { GET } = await routeModulePromise;

    sessionRecord.lifecycleState = "failed";
    sessionRecord.lifecycleError = "snapshot failed";
    sessionRecord.hibernateAfter = new Date(Date.now() + 30_000);

    const response = await GET(
      new Request("http://localhost/api/sandbox/status?sessionId=session-1"),
    );
    const payload = (await response.json()) as {
      status: string;
      hasSnapshot: boolean;
      lifecycle: { state: string | null };
      noticeReceipt: {
        sessionId: string;
        lifecycleVersion: number;
        blocked: boolean;
      };
    };

    expect(response.ok).toBe(true);
    expect(payload.status).toBe("active");
    expect(payload.hasSnapshot).toBe(false);
    expect(payload.lifecycle.state).toBe("failed");
    expect(payload.noticeReceipt).toEqual({
      sessionId: "session-1",
      lifecycleVersion: 10,
      blocked: true,
    });
    expect(updateCalls).toHaveLength(0);
    expect(kickCalls).toHaveLength(0);
  });
  test("retained name-only Boxd record and actual backup are reported separately", async () => {
    sessionRecord.sandboxState = {
      type: "boxd",
      machineName: "legacy-name",
      expiresAt: 0,
    };
    sessionRecord.snapshotUrl = "archive";
    const result = await (
      await (await routeModulePromise).GET(
        new Request("http://localhost/api/sandbox/status?sessionId=session-1"),
      )
    ).json();
    expect(result.status).toBe("no_sandbox");
    expect(result.boxdReferenceRetained).toBe(true);
    expect(result.workspaceBackup.verification).toBe("legacy");
    expect(updateCalls).toHaveLength(0);
  });
});
