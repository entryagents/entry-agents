import { beforeEach, describe, expect, mock, test } from "bun:test";
import { projects, sessions, users } from "@/lib/db/schema";
import { RETAINED_LEGACY_WORKSPACE_NOTICE } from "@/lib/sandbox/provisioning-blockers";

mock.module("server-only", () => ({}));
const realSandbox = await import("@entry-agents/sandbox");
const connectSandbox = mock(async () => {
  throw new Error("retired provider must not be connected");
});
const cleanupBoxdWorkspace = mock(async (_sessionId: string) => true);
const updateSession = mock(async () => {});
const saveSandboxWorkspaceToR2 = mock(async () => null);
const updateSettings = mock(async () => {});
let workspaceRows: Array<{
  id: string;
  sandboxState: unknown;
  snapshotUrl?: string;
}> = [];
const project = { id: "project", userId: "owner", sandboxSizeMode: "pinned" };

mock.module("@entry-agents/sandbox", () => ({
  ...realSandbox,
  connectSandbox,
}));
mock.module("@/lib/db/client", () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          const rows =
            table === projects
              ? [project]
              : table === users
                ? [{}]
                : table === sessions
                  ? workspaceRows
                  : [];
          return Object.assign(Promise.resolve(rows), {
            limit: async () => rows,
          });
        },
      }),
    }),
    update: () => ({ set: () => ({ where: updateSettings }) }),
  },
}));
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => ({ user: { id: "owner" } }),
}));
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => true }));
mock.module("@/lib/db/sessions", () => ({ updateSession }));
mock.module("@/lib/billing/credit-ledger", () => ({
  getUserBillingState: async () => null,
}));
mock.module("@/lib/billing/sandbox-overflow-ledger", () => ({
  getUserSandboxUsageSummary: async () => null,
}));
mock.module("@/lib/sandbox/r2-sandbox-io", () => ({
  saveSandboxWorkspaceToR2,
}));
mock.module("@/lib/sandbox/verified-boxd-cleanup", () => ({
  cleanupBoxdWorkspace,
}));

const size = await import("./sandbox-size/route");
const tier = await import("./sandbox-tier/route");

beforeEach(() => {
  for (const spy of [
    connectSandbox,
    cleanupBoxdWorkspace,
    updateSession,
    saveSandboxWorkspaceToR2,
    updateSettings,
  ])
    spy.mockClear();
  workspaceRows = [
    {
      id: "modal-id",
      sandboxState: {
        type: "modal",
        sandboxId: "old-modal",
        volumeName: "retained-volume",
      },
      snapshotUrl: "backup-modal",
    },
    {
      id: "modal-volume",
      sandboxState: { type: "modal", volumeName: "retained-volume-only" },
    },
    {
      id: "novita-id",
      sandboxState: { type: "novita", sandboxId: "old-novita" },
      snapshotUrl: "backup-novita",
    },
  ];
});

describe("project restart preserves retired workspace references", () => {
  test.each(
    [
      {
        name: "size",
        patch: size.PATCH,
        body: { sandboxSize: "1x4", restartNow: true },
      },
      {
        name: "tier",
        patch: tier.PATCH,
        body: { sandboxTier: "standard", restartNow: true },
      },
    ].flatMap((entry) => [false, true].map((mixed) => ({ ...entry, mixed }))),
  )("$name restart mixed=$mixed", async ({ patch, body, mixed }) => {
    if (mixed)
      workspaceRows.unshift({
        id: "valid-boxd",
        sandboxState: {
          type: "boxd",
          machineId: "healthy",
          machineName: "healthy",
        },
      });
    const initial = structuredClone(workspaceRows);
    const response = await patch(
      new Request("http://localhost/api/projects/project", {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ projectId: "project" }) },
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: RETAINED_LEGACY_WORKSPACE_NOTICE,
      settingsUpdated: true,
      restarted: mixed,
      retainedWorkspaceCount: 3,
    });
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(cleanupBoxdWorkspace).toHaveBeenCalledTimes(mixed ? 1 : 0);
    expect(updateSession).not.toHaveBeenCalled();
    expect(connectSandbox).not.toHaveBeenCalled();
    expect(saveSandboxWorkspaceToR2).not.toHaveBeenCalled();
    expect(workspaceRows).toEqual(initial);
  });
});
