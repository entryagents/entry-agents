import { beforeEach, expect, mock, test } from "bun:test";
const REQUEST_ID = "11111111-2222-4333-8444-555555555555";
const state = { type: "boxd", machineId: "vm_1", machineName: "entry-test" };
let owned = true;
let pending:
  | { active: { remoteCmdId?: string }; state: typeof state }
  | undefined;
const kill = mock(async (_id: string) => {});
const exec = mock(async () => ({
  success: true,
  exitCode: 0,
  stdout: "ok",
  stderr: "",
  truncated: false,
}));
const connect = mock(async () => ({
  killCommand: kill,
  exec,
  workingDirectory: "/home/boxd/workspace",
}));
const requestCancel = mock(async (_session: string, _id: string) => pending);
mock.module("@/app/api/sessions/_lib/session-context", () => ({
  requireAuthenticatedUser: async () => ({ ok: true, userId: "owner" }),
  requireOwnedSessionWithSandboxGuard: async () =>
    owned
      ? {
          ok: true,
          sessionRecord: { id: "s1", userId: "owner", sandboxState: state },
        }
      : {
          ok: false,
          response: Response.json({ error: "Forbidden" }, { status: 403 }),
        },
}));
mock.module("@entry-agents/sandbox", () => ({ connectSandbox: connect }));
mock.module("@/lib/sandbox/utils", () => ({
  hasRuntimeSandboxState: () => true,
}));
mock.module("@/lib/sandbox/workspace-operation-lease", () => ({
  acquireWorkspaceOperation: async () => async () => {},
  WorkspaceOperationBusyError: class extends Error {},
  attachTerminalProviderCommand: async () => false,
  isTerminalRequestId: (id: unknown) => id === REQUEST_ID,
  requestTerminalCancellation: requestCancel,
}));
const { DELETE } = await import("./route");
const request = (id = REQUEST_ID) =>
  DELETE(
    new Request("http://localhost/?commandId=" + id, { method: "DELETE" }),
    { params: Promise.resolve({ sessionId: "s1" }) },
  );
beforeEach(() => {
  owned = true;
  pending = undefined;
  kill.mockClear();
  connect.mockClear();
  requestCancel.mockClear();
});
test("remote stop is scoped to exact owned session and request token", async () => {
  pending = { active: { remoteCmdId: "boxd_123_abc" }, state };
  expect((await request()).status).toBe(200);
  expect(requestCancel).toHaveBeenCalledWith("s1", REQUEST_ID);
  expect(connect).toHaveBeenCalledWith({
    state,
    options: { lightweight: true, createIfMissing: false },
  });
  expect(kill).toHaveBeenCalledWith("boxd_123_abc");
});
test("stop before dispatch records pending cancellation without waking VM", async () => {
  pending = { active: {}, state };
  expect(await (await request()).json()).toEqual({
    requested: true,
    pending: true,
  });
  expect(connect).not.toHaveBeenCalled();
});
test("unowned or mismatched command cannot be killed", async () => {
  owned = false;
  expect((await request()).status).toBe(403);
  owned = true;
  expect((await request("invalid")).status).toBe(400);
  expect((await request()).status).toBe(409);
  expect(kill).not.toHaveBeenCalled();
});
