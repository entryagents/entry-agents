import { beforeEach, describe, expect, mock, test } from "bun:test";
import * as realLibSessionContext from "@/app/api/sessions/_lib/session-context";
import * as realDbSessions from "@/lib/db/sessions";
import * as realSandbox from "@entry-agents/sandbox";

mock.module("server-only", () => ({}));
interface FixtureSession {
  id: string;
  userId: string;
  status: string;
  lifecycleVersion: number;
  lifecycleState: string;
  lifecycleError: string;
  snapshotUrl: string | null;
  sandboxState: {
    type: string;
    machineId?: string;
    machineName?: string;
    volumeName?: string;
  };
  lastActivityAt: Date | null;
  hibernateAfter: Date | null;
  sandboxExpiresAt: Date | null;
  sandboxProvisioningRunId?: string | null;
}
let current: FixtureSession;
let probe: { success: boolean; stdout: string; stderr: string };
let connectError: Error | undefined;
let afterProbe: (() => void) | undefined;
let observedId: string | undefined;
const connectCalls: unknown[] = [];
const updates: unknown[] = [];
mock.module("@/app/api/sessions/_lib/session-context", () => ({
  ...realLibSessionContext,
  requireAuthenticatedUser: async () => ({ ok: true, userId: "user-1" }),
  requireOwnedSession: async () => ({ ok: true, sessionRecord: current }),
}));
mock.module("@/lib/db/sessions", () => ({
  ...realDbSessions,
  getSessionById: async () => current,
  updateSession: async (...args: unknown[]) => {
    updates.push(args);
    return current;
  },
}));
mock.module("@entry-agents/sandbox", () => ({
  ...realSandbox,
  connectSandbox: async (config: {
    state: Record<string, unknown>;
    options: unknown;
  }) => {
    connectCalls.push(config);
    if (connectError) throw connectError;
    return {
      workingDirectory: "/workspace",
      exec: async () => {
        afterProbe?.();
        return probe;
      },
      getState: () => ({
        ...config.state,
        machineId: observedId ?? config.state.machineId,
      }),
    };
  },
}));
const route = import("./route");
async function get() {
  return (await route).GET(
    new Request("http://localhost/api/sandbox/reconnect?sessionId=s"),
  );
}
beforeEach(() => {
  current = {
    id: "s",
    userId: "user-1",
    status: "completed",
    lifecycleVersion: 7,
    lifecycleState: "failed",
    lifecycleError: "snapshot failed",
    snapshotUrl: "snap-1",
    sandboxState: { type: "boxd", machineId: "machine-1" },
    lastActivityAt: null,
    hibernateAfter: null,
    sandboxExpiresAt: new Date(Date.now() + 60_000),
  };
  probe = { success: true, stdout: "ok", stderr: "" };
  connectError = undefined;
  afterProbe = undefined;
  observedId = undefined;
  connectCalls.length = 0;
  updates.length = 0;
});
describe("passive workspace reconnect", () => {
  test("exact running Boxd probe is read only and preserves recorded snapshot", async () => {
    const response = await get();
    const result = await response.json();
    expect(result.status).toBe("connected");
    expect(result.lifecycleVersion).toBe(7);
    expect(result.lifecycle.state).toBe("failed");
    expect(result.hasSnapshot).toBe(true);
    expect(connectCalls).toEqual([
      {
        state: current.sandboxState,
        options: { lightweight: true, resume: false, createIfMissing: false },
      },
    ]);
    expect(updates).toHaveLength(0);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });
  test.each(["410 gone", "404 not found", "timeout", "generic probe failure"])(
    "unsuccessful probe is unverified: %s",
    async (failure) => {
      current.snapshotUrl = null;
      probe = { success: false, stdout: "", stderr: failure };
      const result = await (await get()).json();
      expect(result.status).toBe("unverified");
      expect(result.hasSnapshot).toBe(false);
      expect(current.sandboxState.machineId).toBe("machine-1");
      expect(updates).toHaveLength(0);
    },
  );
  test("non-running exception and wrong machine are not connected", async () => {
    connectError = new Error("Boxd sandbox is not running");
    expect((await (await get()).json()).status).toBe("unverified");
    connectError = undefined;
    observedId = "other-machine";
    expect((await (await get()).json()).status).toBe("unverified");
    expect(updates).toHaveLength(0);
  });
  test("stale probe cannot republish removed machine", async () => {
    afterProbe = () => {
      current = {
        ...current,
        lifecycleVersion: 8,
        sandboxState: { type: "boxd" },
      };
    };
    const result = await (await get()).json();
    expect(result.status).toBe("unverified");
    expect(result.lifecycleVersion).toBe(8);
    expect(current.sandboxState).toEqual({ type: "boxd" });
    expect(updates).toHaveLength(0);
  });
  test("replaced identity and owner loss are refused", async () => {
    afterProbe = () => {
      current = {
        ...current,
        sandboxState: { type: "boxd", machineId: "new-machine" },
      };
    };
    expect((await (await get()).json()).status).toBe("unverified");
    afterProbe = () => {
      current = { ...current, userId: "other" };
    };
    expect((await get()).status).toBe(404);
    expect(updates).toHaveLength(0);
  });
  test.each([
    "hibernating",
    "migrating",
    "provisioning",
    "restoring",
    "archived",
  ])("busy lifecycle not probed: %s", async (lifecycleState) => {
    current.lifecycleState = lifecycleState;
    expect((await (await get()).json()).status).toBe("unverified");
    expect(connectCalls).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });
  test("name-only and active claim never connect; truly empty is no sandbox", async () => {
    current.sandboxState = { type: "boxd", machineName: "retained-name" };
    expect((await (await get()).json()).status).toBe("unverified");
    current.sandboxState = { type: "boxd" };
    current.sandboxProvisioningRunId = "pending";
    expect((await (await get()).json()).status).toBe("unverified");
    current.sandboxProvisioningRunId = null;
    expect((await (await get()).json()).status).toBe("no_sandbox");
    expect(connectCalls).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });
  test("retired Modal volume remains untouched", async () => {
    current.sandboxState = { type: "modal", volumeName: "legacy" };
    current.snapshotUrl = null;
    const result = await (await get()).json();
    expect(result.status).toBe("no_sandbox");
    expect(result.hasSnapshot).toBe(false);
    expect(connectCalls).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });
});
