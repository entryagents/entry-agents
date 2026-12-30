import { beforeEach, describe, expect, mock, test } from "bun:test";
import * as realLibSessionContext from "@/app/api/sessions/_lib/session-context";
import * as realSessionGetServerSession from "@/lib/session/get-server-session";

mock.module("server-only", () => ({}));

const CODE_EDITOR_PID_FILE = "/tmp/entry-agents-code-server.pid";
const CODE_EDITOR_LOCK_DIR = "/tmp/entry-agents-code-server.lock";
const RUNNING_CODE_SERVER_PID = "9001";

const currentSessionRecord = {
  userId: "user-1",
  lifecycleState: "active",
  sandboxProvisioningRunId: null as string | null,
  sandboxState: {
    type: "boxd" as const,
    machineId: "machine-1",
    machineName: "entry-test-machine",
  },
};

let fileContents = new Map<string, string>();
let directories = new Set<string>();
let runningPids = new Set<string>();
let processListOutput = "";
let portProbeStatusCode: string | null = null;
let lastLaunchCommand: string | null = null;
let lastLaunchCwd: string | null = null;
let currentAuthSession: {
  authProvider?: "vercel" | "github";
  user: {
    id: string;
    email?: string;
  };
} | null = null;

function successResult(stdout = "") {
  return {
    success: true,
    exitCode: 0,
    stdout,
    stderr: "",
    truncated: false,
  };
}

function failureResult(stderr: string) {
  return {
    success: false,
    exitCode: 1,
    stdout: "",
    stderr,
    truncated: false,
  };
}

function removeProcessFromList(pid: string) {
  processListOutput = processListOutput
    .split("\n")
    .filter((line) => !line.trimStart().startsWith(`${pid} `))
    .join("\n");
}

const requireAuthenticatedUserMock = mock(async () => ({
  ok: true as const,
  userId: "user-1",
}));
const requireOwnedSessionMock = mock(async () => ({
  ok: true as const,
  sessionRecord: currentSessionRecord,
}));
const execMock = mock(async (command: string) => {
  if (command === "ps -eo pid=,args=") {
    return successResult(processListOutput);
  }

  if (command.startsWith("kill -0 ")) {
    const pid = command.slice("kill -0 ".length).trim();
    return runningPids.has(pid)
      ? successResult()
      : failureResult(`No such process: ${pid}`);
  }

  if (command.startsWith("kill ")) {
    const pid = command.match(/^kill ([0-9]+)/)?.[1];
    if (pid) {
      runningPids.delete(pid);
      removeProcessFromList(pid);
    }
    return successResult();
  }

  if (command.startsWith("rm -f ")) {
    const filePath = command.match(/^rm -f '(.+)'$/)?.[1];
    if (filePath) {
      fileContents.delete(filePath);
    }
    return successResult();
  }

  if (command === `mkdir '${CODE_EDITOR_LOCK_DIR}'`) {
    if (directories.has(CODE_EDITOR_LOCK_DIR)) {
      return failureResult("File exists");
    }
    directories.add(CODE_EDITOR_LOCK_DIR);
    return successResult();
  }

  if (command === `rmdir '${CODE_EDITOR_LOCK_DIR}'`) {
    directories.delete(CODE_EDITOR_LOCK_DIR);
    return successResult();
  }

  if (command.includes("curl -s -o /dev/null")) {
    return portProbeStatusCode === null
      ? failureResult("connection refused")
      : successResult(portProbeStatusCode);
  }

  throw new Error(`Unexpected exec command: ${command}`);
});
const readFileMock = mock(async (filePath: string) => {
  const content = fileContents.get(filePath);
  if (content === undefined) {
    throw new Error(`Missing file: ${filePath}`);
  }
  return content;
});
const execDetachedMock = mock(async (command: string, cwd: string) => {
  lastLaunchCommand = command;
  lastLaunchCwd = cwd;

  fileContents.set(CODE_EDITOR_PID_FILE, `${RUNNING_CODE_SERVER_PID}\n`);
  runningPids.add(RUNNING_CODE_SERVER_PID);
  portProbeStatusCode = "200";
  processListOutput = ` ${RUNNING_CODE_SERVER_PID} code-server --port 8888 --auth none --bind-addr 0.0.0.0:8888 /vercel/sandbox\n`;

  return { commandId: "cmd-1" };
});
const domainMock = mock((port: number) => `https://sb-${port}.vercel.run`);
const connectSandboxMock = mock(
  async (
    _state?: unknown,
    _options?: {
      resume?: boolean;
      createIfMissing?: boolean;
      lightweight?: boolean;
    },
  ) => ({
    workingDirectory: "/vercel/sandbox",
    exec: execMock,
    readFile: readFileMock,
    execDetached: execDetachedMock,
    domain: domainMock,
  }),
);

let fallbackClaim: string | null = null;
const provisionSessionSandboxMock = mock(async () => ({
  sandbox: {
    workingDirectory: "/vercel/sandbox",
    exec: execMock,
    readFile: readFileMock,
    execDetached: execDetachedMock,
    domain: domainMock,
  },
  session: { ...currentSessionRecord, sandboxProvisioningRunId: fallbackClaim },
}));
mock.module("@/lib/sandbox/provisioning", () => ({
  provisionSessionSandbox: provisionSessionSandboxMock,
}));

mock.module("@/app/api/sessions/_lib/session-context", () => ({
  ...realLibSessionContext,
  requireAuthenticatedUser: requireAuthenticatedUserMock,
  requireOwnedSession: requireOwnedSessionMock,
}));

mock.module("@entry-agents/sandbox", () => ({
  connectSandbox: connectSandboxMock,
}));

mock.module("@/lib/session/get-server-session", () => ({
  ...realSessionGetServerSession,
  getServerSession: async () => currentAuthSession,
}));

const routeModulePromise = import("./route");

function createRouteContext(sessionId = "session-1") {
  return {
    params: Promise.resolve({ sessionId }),
  };
}

describe("/api/sessions/[sessionId]/code-editor", () => {
  beforeEach(() => {
    fileContents = new Map<string, string>();
    directories = new Set<string>();
    runningPids = new Set<string>();
    processListOutput = "";
    portProbeStatusCode = null;
    lastLaunchCommand = null;
    lastLaunchCwd = null;
    currentAuthSession = null;
    currentSessionRecord.lifecycleState = "active";
    currentSessionRecord.sandboxProvisioningRunId = null;
    fallbackClaim = null;
    provisionSessionSandboxMock.mockClear();
    requireAuthenticatedUserMock.mockClear();
    requireOwnedSessionMock.mockClear();
    connectSandboxMock.mockClear();
    execMock.mockClear();
    readFileMock.mockClear();
    execDetachedMock.mockClear();
    domainMock.mockClear();
  });

  test("editor refuses retained nonactive workspace and never calls provider", async () => {
    const { POST } = await routeModulePromise;
    currentSessionRecord.sandboxProvisioningRunId = "historical-claim";
    currentSessionRecord.lifecycleState = "hibernated";
    const response = await POST(
      new Request("http://localhost/api/sessions/session-1/code-editor", {
        method: "POST",
      }),
      createRouteContext(),
    );
    expect(response.status).toBe(409);
    expect(connectSandboxMock).not.toHaveBeenCalled();
    expect(execMock).not.toHaveBeenCalled();
  });

  test("verified active editor direct attach never wakes a Boxd machine", async () => {
    const { GET } = await routeModulePromise;
    currentSessionRecord.sandboxProvisioningRunId = "historical-claim";
    const response = await GET(
      new Request("http://localhost/api/sessions/session-1/code-editor"),
      createRouteContext(),
    );
    expect(response.status).toBe(200);
    expect(connectSandboxMock).toHaveBeenCalledWith(
      currentSessionRecord.sandboxState,
      expect.objectContaining({
        resume: false,
        createIfMissing: false,
        lightweight: true,
      }),
    );
  });

  test("missing passive editor proxy refuses before any launch or wake", async () => {
    const { POST } = await routeModulePromise;
    currentSessionRecord.sandboxProvisioningRunId = "historical-claim";
    domainMock.mockImplementationOnce(() => {
      throw new Error("No existing proxy route for preview port");
    });
    const response = await POST(
      new Request("http://localhost/api/sessions/session-1/code-editor", {
        method: "POST",
      }),
      createRouteContext(),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error:
        "Workspace editor connection is not ready. Open the workspace and retry.",
    });
    expect(execDetachedMock).not.toHaveBeenCalled();
    expect(execMock).not.toHaveBeenCalled();
    expect(connectSandboxMock).toHaveBeenCalledWith(
      currentSessionRecord.sandboxState,
      expect.objectContaining({ resume: false, createIfMissing: false }),
    );
  });

  test.each([
    ["initial claim retained", "historical-claim", null],
    ["newly retained on fallback", null, "historical-claim"],
  ] as const)(
    "central passive fallback retains missing-proxy preflight: %s",
    async (_label, initial, final) => {
      const { POST } = await routeModulePromise;
      currentSessionRecord.sandboxProvisioningRunId = initial;
      fallbackClaim = final;
      connectSandboxMock.mockImplementationOnce(async () => {
        throw new Error("Boxd sandbox is not running");
      });
      domainMock.mockImplementationOnce(() => {
        throw new Error("No existing proxy route for preview port");
      });
      const response = await POST(
        new Request("http://localhost/api/sessions/session-1/code-editor", {
          method: "POST",
        }),
        createRouteContext(),
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error:
          "Workspace editor connection is not ready. Open the workspace and retry.",
      });
      expect(provisionSessionSandboxMock).toHaveBeenCalledTimes(1);
      expect(execDetachedMock).not.toHaveBeenCalled();
      expect(execMock).not.toHaveBeenCalled();
    },
  );

  test("ordinary unclaimed existing editor can explicitly wake a stopped workspace", async () => {
    const { POST } = await routeModulePromise;
    const response = await POST(
      new Request("http://localhost/api/sessions/session-1/code-editor", {
        method: "POST",
      }),
      createRouteContext(),
    );
    expect(response.status).toBe(200);
    expect(connectSandboxMock).toHaveBeenCalledWith(
      currentSessionRecord.sandboxState,
      expect.objectContaining({ resume: true, createIfMissing: false }),
    );
    expect(execDetachedMock).toHaveBeenCalledTimes(1);
  });

  test("GET ignores unrelated processes that happen to use the editor port", async () => {
    const { GET } = await routeModulePromise;

    processListOutput = " 4321 python -m http.server 8000\n";
    runningPids.add("4321");
    portProbeStatusCode = "200";

    const response = await GET(
      new Request("http://localhost/api/sessions/session-1/code-editor"),
      createRouteContext(),
    );
    const body = (await response.json()) as {
      running: boolean;
      url: string | null;
      port: number;
    };

    expect(response.status).toBe(200);
    expect(body).toEqual({
      running: false,
      url: null,
      port: 8888,
    });
  });

  test("POST returns a conflict instead of opening an unrelated app on the editor port", async () => {
    const { POST } = await routeModulePromise;

    processListOutput = " 4321 python -m http.server 8000\n";
    runningPids.add("4321");
    portProbeStatusCode = "200";

    const response = await POST(
      new Request("http://localhost/api/sessions/session-1/code-editor", {
        method: "POST",
      }),
      createRouteContext(),
    );
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(409);
    expect(body).toEqual({
      error: "Port 8888 is already in use by another process",
    });
    expect(execDetachedMock).toHaveBeenCalledTimes(0);
  });

  test("POST reuses an existing code-server process found via process list when the pid file is missing", async () => {
    const { POST } = await routeModulePromise;

    processListOutput =
      " 9001 code-server --port 8888 --auth none --bind-addr 0.0.0.0:8888 /vercel/sandbox\n";
    runningPids.add(RUNNING_CODE_SERVER_PID);

    const response = await POST(
      new Request("http://localhost/api/sessions/session-1/code-editor", {
        method: "POST",
      }),
      createRouteContext(),
    );
    const body = (await response.json()) as { url: string; port: number };

    expect(response.status).toBe(200);
    expect(body).toEqual({
      url: "https://sb-8888.vercel.run",
      port: 8888,
    });
    expect(execDetachedMock).toHaveBeenCalledTimes(0);
  });

  test("POST normalizes bare Boxd preview domains with https://", async () => {
    domainMock.mockImplementationOnce(() => "p8888.entry-test-machine.boxd.sh");
    const { POST } = await routeModulePromise;

    const response = await POST(
      new Request(
        "https://entry-agents.dev/api/sessions/session-1/code-editor",
        {
          method: "POST",
        },
      ),
      createRouteContext(),
    );
    const body = (await response.json()) as { url: string; port: number };

    expect(response.status).toBe(200);
    expect(body).toEqual({
      url: "https://p8888.entry-test-machine.boxd.sh",
      port: 8888,
    });
  });

  test("DELETE does not claim success when only another app is using the editor port", async () => {
    const { DELETE } = await routeModulePromise;

    processListOutput = " 4321 python -m http.server 8000\n";
    runningPids.add("4321");
    portProbeStatusCode = "200";

    const response = await DELETE(
      new Request("http://localhost/api/sessions/session-1/code-editor", {
        method: "DELETE",
      }),
      createRouteContext(),
    );
    const body = (await response.json()) as { stopped: boolean };

    expect(response.status).toBe(200);
    expect(body).toEqual({ stopped: false });
    expect(runningPids.has("4321")).toBe(true);
  });

  test("POST launches code-server when the port is free", async () => {
    const { POST } = await routeModulePromise;

    const response = await POST(
      new Request("http://localhost/api/sessions/session-1/code-editor", {
        method: "POST",
      }),
      createRouteContext(),
    );
    const body = (await response.json()) as { url: string; port: number };

    expect(response.status).toBe(200);
    expect(body).toEqual({
      url: "https://sb-8888.vercel.run",
      port: 8888,
    });
    expect(execDetachedMock).toHaveBeenCalledTimes(1);
    expect(lastLaunchCwd).toBe("/vercel/sandbox");
    expect(lastLaunchCommand).toContain("code-server --port 8888");
    expect(fileContents.get(CODE_EDITOR_PID_FILE)).toBe(
      `${RUNNING_CODE_SERVER_PID}\n`,
    );
  });
});
