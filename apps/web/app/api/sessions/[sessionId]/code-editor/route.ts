import { connectSandbox } from "@entry-agents/sandbox";
import {
  requireAuthenticatedUser,
  requireOwnedSession,
} from "@/app/api/sessions/_lib/session-context";
import { CODE_SERVER_PORT, DEFAULT_SANDBOX_PORTS } from "@/lib/sandbox/config";
import { provisionSessionSandbox } from "@/lib/sandbox/provisioning";
import { isVerifiedDemandWorkspace } from "@/lib/sandbox/workspace-demand-gate";
import { PROVISIONING_STATE_UNKNOWN_NOTICE } from "@/lib/sandbox/provisioning-blockers";
import { SandboxCapacityQueuedError } from "@/lib/sandbox/admission-errors";
import { kickSandboxProvisioningWorkflow } from "@/lib/sandbox/provisioning-kick";
import {
  isSandboxActive,
  isSandboxState,
  isSandboxUnavailableError,
  normalizeSandboxPreviewUrl,
} from "@/lib/sandbox/utils";

type RouteContext = {
  params: Promise<{ sessionId: string }>;
};

export type CodeEditorLaunchResponse = {
  url: string;
  port: number;
};

export type CodeEditorStatusResponse = {
  running: boolean;
  url: string | null;
  port: number;
};

export type CodeEditorStopResponse = {
  stopped: boolean;
};

const CODE_SERVER_PIDFILE = "/tmp/entry-agents-code-server.pid";
const CODE_SERVER_LOCKDIR = "/tmp/entry-agents-code-server.lock";

type ConnectedSandbox = Awaited<ReturnType<typeof connectSandbox>>;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

async function connectCodeEditorSandbox(
  sessionId: string,
  userId: string,
  allowProvision = false,
) {
  const sessionContext = await requireOwnedSession({ userId, sessionId });
  if (!sessionContext.ok) {
    return sessionContext;
  }

  const { sessionRecord } = sessionContext;
  const sandboxState = sessionRecord.sandboxState;
  const retainedClaimReconnectOnly = Boolean(
    sessionRecord.sandboxProvisioningRunId,
  );
  if (
    sessionRecord.sandboxProvisioningRunId &&
    !isVerifiedDemandWorkspace(sessionRecord)
  )
    return {
      ok: false as const,
      response: Response.json(
        {
          error: PROVISIONING_STATE_UNKNOWN_NOTICE,
          code: "WORKSPACE_RECOVERY_REQUIRED",
        },
        { status: 409 },
      ),
    };

  if (!allowProvision && !isSandboxActive(sandboxState)) {
    return { ok: true as const, sandbox: null };
  }
  // Opening the editor is itself a valid request to wake the Workspace. Do
  // not force the user to press a separate Resume button first. Provisioning
  // is idempotent for boxd and also repairs legacy/incomplete provider state.
  if (!isSandboxActive(sandboxState)) {
    const provisioned = await provisionSessionSandbox({ sessionId, userId });
    return {
      ok: true as const,
      sandbox: provisioned.sandbox,
      passiveRetained:
        retainedClaimReconnectOnly ||
        Boolean(provisioned.session.sandboxProvisioningRunId),
    };
  }

  if (!sandboxState || !isSandboxState(sandboxState)) {
    const provisioned = await provisionSessionSandbox({ sessionId, userId });
    return {
      ok: true as const,
      sandbox: provisioned.sandbox,
      passiveRetained:
        retainedClaimReconnectOnly ||
        Boolean(provisioned.session.sandboxProvisioningRunId),
    };
  }

  try {
    const sandbox = await connectSandbox(sandboxState, {
      ports: DEFAULT_SANDBOX_PORTS,
      skipGitWorkspaceBootstrap: true,
      lightweight: true,
      // A known retained marker is never authority to resume a provider.
      // Preserve ordinary explicitly requested wake for unclaimed workspaces.
      resume: retainedClaimReconnectOnly ? false : allowProvision,
      createIfMissing: false,
    });

    return {
      ok: true as const,
      sandbox,
      passiveRetained: retainedClaimReconnectOnly,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!allowProvision && isSandboxUnavailableError(message))
      return { ok: true as const, sandbox: null };
    if (!isSandboxUnavailableError(message)) {
      throw error;
    }

    // A stored machine or snapshot can disappear before its lifecycle row is
    // updated. Reprovision through the normal idempotent path so the editor
    // does not trap the user in a permanent Retry state.
    try {
      const provisioned = await provisionSessionSandbox({ sessionId, userId });
      return {
        ok: true as const,
        sandbox: provisioned.sandbox,
        passiveRetained:
          retainedClaimReconnectOnly ||
          Boolean(provisioned.session.sandboxProvisioningRunId),
      };
    } catch (recoveryError) {
      if (recoveryError instanceof SandboxCapacityQueuedError)
        throw recoveryError;
      console.error(
        "Failed to recover Workspace for code editor:",
        recoveryError,
      );
      return {
        ok: false as const,
        response: Response.json(
          {
            error:
              "Workspace is temporarily unavailable. Please retry in a moment.",
          },
          { status: 503 },
        ),
      };
    }
  }
}

async function getRunningCodeServerPid(
  sandbox: ConnectedSandbox,
): Promise<string | null> {
  try {
    const pid = (await sandbox.readFile(CODE_SERVER_PIDFILE, "utf-8")).trim();
    if (!/^[1-9][0-9]*$/.test(pid)) {
      await sandbox.exec(
        `rm -f ${shellQuote(CODE_SERVER_PIDFILE)}`,
        "/tmp",
        5_000,
      );
      return null;
    }

    const checkResult = await sandbox.exec(`kill -0 ${pid}`, "/tmp", 5_000);
    if (!checkResult.success) {
      await sandbox.exec(
        `rm -f ${shellQuote(CODE_SERVER_PIDFILE)}`,
        "/tmp",
        5_000,
      );
      return null;
    }

    return pid;
  } catch {
    return null;
  }
}

function isCodeServerProcessCommand(command: string): boolean {
  return (
    command.includes("code-server") &&
    (command.includes(`--port ${CODE_SERVER_PORT}`) ||
      command.includes(`--bind-addr 0.0.0.0:${CODE_SERVER_PORT}`))
  );
}

async function findCodeServerPidFromProcessList(
  sandbox: ConnectedSandbox,
): Promise<string | null> {
  try {
    const processListResult = await sandbox.exec(
      "ps -eo pid=,args=",
      "/tmp",
      5_000,
    );
    if (!processListResult.success) {
      return null;
    }

    for (const line of processListResult.stdout.split("\n")) {
      const match = line.trim().match(/^([1-9][0-9]*)\s+(.*)$/);
      if (!match) {
        continue;
      }

      const [, pid, command] = match;
      if (!isCodeServerProcessCommand(command)) {
        continue;
      }

      const checkResult = await sandbox.exec(`kill -0 ${pid}`, "/tmp", 5_000);
      if (checkResult.success) {
        return pid;
      }
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Check if something is listening on the code-server port by attempting
 * a connection. Uses curl which is universally available in the sandbox
 * (ss/fuser/lsof are not installed).
 */
async function isPortInUse(
  sandbox: ConnectedSandbox,
  port: number,
): Promise<boolean> {
  const result = await sandbox.exec(
    `curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:${port}/healthz 2>/dev/null || curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:${port}/ 2>/dev/null || (bash -c "exec 3<>/dev/tcp/127.0.0.1/${port}" 2>/dev/null && echo 200)`,
    "/tmp",
    10_000,
  );
  // Any HTTP response (even 302/404) means something is listening
  const code = Number.parseInt(result.stdout.trim(), 10);
  return result.success && !Number.isNaN(code) && code > 0;
}

async function waitForCodeServer(
  sandbox: ConnectedSandbox,
  attempts = 80,
): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await isPortInUse(sandbox, CODE_SERVER_PORT)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

async function findRunningCodeServerPid(
  sandbox: ConnectedSandbox,
): Promise<string | null> {
  const pid = await getRunningCodeServerPid(sandbox);
  if (pid) {
    return pid;
  }

  return findCodeServerPidFromProcessList(sandbox);
}

/**
 * Check if code-server is running, using a tracked PID first and then
 * a process-list lookup for code-server specifically.
 */
async function isCodeServerRunning(
  sandbox: ConnectedSandbox,
): Promise<boolean> {
  const pid = await findRunningCodeServerPid(sandbox);
  return pid !== null;
}

async function stopCodeServer(sandbox: ConnectedSandbox): Promise<boolean> {
  const pid = await findRunningCodeServerPid(sandbox);
  if (!pid) {
    await sandbox
      .exec(`rm -f ${shellQuote(CODE_SERVER_PIDFILE)}`, "/tmp", 5_000)
      .catch(() => undefined);
    return false;
  }

  await sandbox.exec(`kill ${pid} 2>/dev/null || true`, "/tmp", 5_000);
  await sandbox.exec(`rm -f ${shellQuote(CODE_SERVER_PIDFILE)}`, "/tmp", 5_000);

  const checkResult = await sandbox.exec(`kill -0 ${pid}`, "/tmp", 5_000);
  return !checkResult.success;
}

async function acquireCodeServerLaunchLock(
  sandbox: ConnectedSandbox,
): Promise<boolean> {
  // A crashed request can leave the lock directory behind forever. Only
  // remove locks older than 30 seconds, which is longer than a normal launch
  // but short enough to recover automatically after a lost request.
  await sandbox
    .exec(
      `find ${shellQuote(CODE_SERVER_LOCKDIR)} -maxdepth 0 -mmin +0.5 -exec rmdir {} ; 2>/dev/null || true`,
      "/tmp",
      3_000,
    )
    .catch(() => undefined);

  const result = await sandbox.exec(
    `mkdir ${shellQuote(CODE_SERVER_LOCKDIR)}`,
    "/tmp",
    5_000,
  );
  return result.success;
}

async function releaseCodeServerLaunchLock(
  sandbox: ConnectedSandbox,
): Promise<void> {
  await sandbox
    .exec(`rmdir ${shellQuote(CODE_SERVER_LOCKDIR)}`, "/tmp", 5_000)
    .catch(() => undefined);
}

export async function GET(_req: Request, context: RouteContext) {
  const authResult = await requireAuthenticatedUser();
  if (!authResult.ok) {
    return authResult.response;
  }

  const { sessionId } = await context.params;

  try {
    const sandboxResult = await connectCodeEditorSandbox(
      sessionId,
      authResult.userId,
    );
    if (!sandboxResult.ok) {
      return sandboxResult.response;
    }

    const { sandbox } = sandboxResult;
    const port = CODE_SERVER_PORT;
    const running = sandbox ? await isCodeServerRunning(sandbox) : false;

    return Response.json(
      {
        running,
        url:
          running && sandbox?.domain
            ? normalizeSandboxPreviewUrl(sandbox.domain(port))
            : null,
        port,
      } satisfies CodeEditorStatusResponse,
      {
        headers: {
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        },
      },
    );
  } catch (error) {
    console.error("Failed to check code editor status:", error);
    return Response.json(
      { error: "Failed to check code editor status" },
      { status: 500 },
    );
  }
}

export async function POST(req: Request, context: RouteContext) {
  const authResult = await requireAuthenticatedUser();
  if (!authResult.ok) {
    return authResult.response;
  }

  const { sessionId } = await context.params;

  try {
    const sandboxResult = await connectCodeEditorSandbox(
      sessionId,
      authResult.userId,
      true,
    );
    if (!sandboxResult.ok) {
      return sandboxResult.response;
    }

    const { sandbox } = sandboxResult;
    if (!sandbox?.execDetached) {
      return Response.json(
        { error: "Sandbox does not support background commands" },
        { status: 500 },
      );
    }

    if (!sandbox.domain) {
      return Response.json(
        { error: "Sandbox does not expose preview URLs" },
        { status: 500 },
      );
    }

    const port = CODE_SERVER_PORT;
    const workingDirectory = sandbox.workingDirectory;
    // Only the retained-claim passive path must prove an existing route
    // before launching. Ordinary unclaimed explicit wake keeps its prior flow.
    let editorUrl: string | undefined;
    if ("passiveRetained" in sandboxResult && sandboxResult.passiveRetained) {
      try {
        editorUrl = normalizeSandboxPreviewUrl(sandbox.domain(port));
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === "No existing proxy route for preview port"
        ) {
          return Response.json(
            {
              error:
                "Workspace editor connection is not ready. Open the workspace and retry.",
            },
            { status: 409 },
          );
        }
        throw error;
      }
    }

    const hasLaunchLock = await acquireCodeServerLaunchLock(sandbox);
    if (!hasLaunchLock) {
      return Response.json(
        { error: "Code editor is already launching" },
        { status: 409 },
      );
    }

    try {
      // Reuse an existing code-server process when we can positively identify it.
      if (await isCodeServerRunning(sandbox)) {
        return Response.json(
          {
            url: editorUrl ?? normalizeSandboxPreviewUrl(sandbox.domain(port)),
            port,
          } satisfies CodeEditorLaunchResponse,
          {
            headers: {
              "Cache-Control": "no-store",
              "Referrer-Policy": "no-referrer",
            },
          },
        );
      }

      if (await isPortInUse(sandbox, port)) {
        return Response.json(
          { error: `Port ${port} is already in use by another process` },
          { status: 409 },
        );
      }

      // Launch code-server in detached mode, auto-installing code-server if missing in minimal base images.
      const launchCommand = [
        `printf '%s' "$$" > ${shellQuote(CODE_SERVER_PIDFILE)}`,
        `export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"`,
        `if ! command -v code-server >/dev/null 2>&1; then (command -v curl >/dev/null 2>&1 || (apt-get update -qq && apt-get install -y -qq curl ca-certificates >/dev/null 2>&1) || (apk add --no-cache curl ca-certificates >/dev/null 2>&1) || true); (curl -fsSL https://code-server.dev/install.sh | sh -s -- --method=standalone >/dev/null 2>&1 || curl -fsSL https://code-server.dev/install.sh | sh >/dev/null 2>&1); export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"; fi`,
        `exec code-server --port ${port} --auth none --bind-addr 0.0.0.0:${port} --disable-telemetry ${shellQuote(workingDirectory)}`,
      ].join(" && ");

      try {
        await sandbox.execDetached(launchCommand, workingDirectory);
        const ready =
          (await waitForCodeServer(sandbox)) ||
          (await isCodeServerRunning(sandbox));
        if (!ready) {
          throw new Error(
            "Code editor did not become ready on its Workspace port",
          );
        }
      } catch (error) {
        const pid = await findRunningCodeServerPid(sandbox);
        if (!pid) {
          await sandbox
            .exec(
              `rm -f ${shellQuote(CODE_SERVER_PIDFILE)}`,
              workingDirectory,
              5_000,
            )
            .catch(() => undefined);
        }
        throw error;
      }

      return Response.json(
        {
          url: editorUrl ?? normalizeSandboxPreviewUrl(sandbox.domain(port)),
          port,
        } satisfies CodeEditorLaunchResponse,
        {
          headers: {
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          },
        },
      );
    } finally {
      await releaseCodeServerLaunchLock(sandbox);
    }
  } catch (error) {
    if (error instanceof SandboxCapacityQueuedError) {
      try {
        const kick = await kickSandboxProvisioningWorkflow(
          sessionId,
          error.queueId,
        );
        if (kick.status === "skipped")
          throw new Error("Admission worker did not start", { cause: error });
      } catch {
        return Response.json(
          {
            error:
              "Workspace queued but worker could not start. Retry the editor explicitly.",
            code: error.code,
            queueId: error.queueId,
            position: error.position,
          },
          { status: 503 },
        );
      }
      return Response.json(
        {
          status: "waiting",
          code: error.code,
          queueId: error.queueId,
          position: error.position,
        },
        { status: 202 },
      );
    }
    console.error("Failed to launch code editor:", error);
    return Response.json(
      { error: "Failed to launch code editor" },
      { status: 500 },
    );
  }
}

export async function DELETE(_req: Request, context: RouteContext) {
  const authResult = await requireAuthenticatedUser();
  if (!authResult.ok) {
    return authResult.response;
  }

  const { sessionId } = await context.params;

  try {
    const sandboxResult = await connectCodeEditorSandbox(
      sessionId,
      authResult.userId,
    );
    if (!sandboxResult.ok) {
      return sandboxResult.response;
    }

    const stopped = sandboxResult.sandbox
      ? await stopCodeServer(sandboxResult.sandbox)
      : true;

    return Response.json({ stopped } satisfies CodeEditorStopResponse);
  } catch (error) {
    console.error("Failed to stop code editor:", error);
    return Response.json(
      { error: "Failed to stop code editor" },
      { status: 500 },
    );
  }
}
