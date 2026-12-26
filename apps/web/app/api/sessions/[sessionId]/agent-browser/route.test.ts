import { beforeEach, expect, mock, test } from "bun:test";
import * as realContext from "@/app/api/sessions/_lib/session-context";

mock.module("server-only", () => ({}));

const state = {
  type: "boxd",
  machineId: "machine-1",
  machineName: "entry-test",
};
const session = {
  id: "session-1",
  userId: "user-1",
  sandboxState: state,
  lifecycleState: "active",
  lifecycleRunId: null as string | null,
};
let authorized = true;
let owned = true;
let leaseBusy = false;
let execFailure = false;
const calls: string[] = [];
const connectCalls: unknown[][] = [];
class WorkspaceOperationBusyError extends Error {
  readonly name = "WorkspaceOperationBusyError";
}

mock.module("@/app/api/sessions/_lib/session-context", () => ({
  ...realContext,
  requireAuthenticatedUser: async () =>
    authorized
      ? { ok: true, userId: session.userId }
      : {
          ok: false,
          response: Response.json(
            { error: "Not authenticated" },
            { status: 401 },
          ),
        },
  requireOwnedSessionWithSandboxGuard: async () =>
    owned
      ? { ok: true, sessionRecord: session }
      : {
          ok: false,
          response: Response.json({ error: "Forbidden" }, { status: 403 }),
        },
}));
mock.module("@/lib/sandbox/workspace-operation-lease", () => ({
  WorkspaceOperationBusyError,
  acquireWorkspaceOperation: async () => {
    calls.push("claim");
    if (leaseBusy) throw new WorkspaceOperationBusyError("Workspace busy");
    return async () => {
      calls.push("release");
    };
  },
}));
mock.module("@entry-agents/sandbox", () => ({
  connectSandbox: async (...args: unknown[]) => {
    calls.push("connect");
    connectCalls.push(args);
    return {
      workingDirectory: "/workspace",
      exec: async () => {
        calls.push("exec");
        if (execFailure) throw new Error("fixture execution failed");
        return {
          success: true,
          stdout: `image/jpeg\n${"A".repeat(120)}\n___ENTRY_FRAME_META___\nhttps://example.com/\n`,
          stderr: "",
        };
      },
    };
  },
}));

const route = import("./route");
async function request(op: Record<string, unknown>) {
  const { POST } = await route;
  return POST(
    new Request("http://localhost/api/sessions/session-1/agent-browser", {
      method: "POST",
      body: JSON.stringify(op),
    }),
    { params: Promise.resolve({ sessionId: session.id }) },
  );
}
beforeEach(() => {
  authorized = true;
  owned = true;
  leaseBusy = false;
  execFailure = false;
  session.lifecycleState = "active";
  session.lifecycleRunId = null;
  calls.length = 0;
  connectCalls.length = 0;
});

test.each(["frame", "console"])(
  "passive %s inspection never resumes, creates or acquires a writer lease",
  async (op) => {
    expect((await request({ op })).status).toBe(200);
    expect(calls).toEqual(["connect", "exec"]);
    expect(connectCalls).toEqual([
      [state, { lightweight: true, resume: false, createIfMissing: false }],
    ]);
  },
);

test("manual browser operation uses writer lease and only the existing sandbox", async () => {
  expect(
    (await request({ op: "open", url: "https://example.com/" })).status,
  ).toBe(200);
  expect(calls).toEqual(["claim", "connect", "exec", "release"]);
  expect(connectCalls).toEqual([
    [state, { lightweight: true, resume: true, createIfMissing: false }],
  ]);
});

test("manual operation cannot race an existing writer", async () => {
  leaseBusy = true;
  expect((await request({ op: "click", x: 5, y: 5 })).status).toBe(409);
  expect(calls).toEqual(["claim"]);
});

test("manual lease releases even on sandbox execution error", async () => {
  execFailure = true;
  expect((await request({ op: "nav", dir: "reload" })).status).toBe(500);
  expect(calls).toEqual(["claim", "connect", "exec", "release"]);
});

test("both frame and mutation stop before provider work during verified cleanup", async () => {
  session.lifecycleState = "hibernating";
  session.lifecycleRunId = "verified-cleanup:1:id";
  expect((await request({ op: "frame" })).status).toBe(409);
  expect(
    (await request({ op: "open", url: "https://example.com/" })).status,
  ).toBe(409);
  expect(calls).toEqual([]);
});

test("auth and ownership failures do not touch the sandbox", async () => {
  authorized = false;
  expect((await request({ op: "frame" })).status).toBe(401);
  authorized = true;
  owned = false;
  expect((await request({ op: "frame" })).status).toBe(403);
  expect(calls).toEqual([]);
});
