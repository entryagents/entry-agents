import {
  acquireWorkspaceOperation,
  attachTerminalProviderCommand,
  isTerminalRequestId,
  requestTerminalCancellation,
  WorkspaceOperationBusyError,
} from "@/lib/sandbox/workspace-operation-lease";
import { connectSandbox } from "@entry-agents/sandbox";
import {
  requireAuthenticatedUser,
  requireOwnedSessionWithSandboxGuard,
} from "@/app/api/sessions/_lib/session-context";
import { hasRuntimeSandboxState } from "@/lib/sandbox/utils";

type RouteContext = {
  params: Promise<{ sessionId: string }>;
};

export type TerminalExecRequest = {
  command: string;
  cwd?: string;
  commandId?: string;
};

export type TerminalExecResponse = {
  success: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  cwd: string;
  truncated: boolean;
};

export async function POST(req: Request, context: RouteContext) {
  const authResult = await requireAuthenticatedUser();
  if (!authResult.ok) {
    return authResult.response;
  }

  const { sessionId } = await context.params;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const rawCommand =
    typeof (body as Record<string, unknown>)?.command === "string"
      ? ((body as Record<string, unknown>).command as string).trim()
      : "";
  if (!rawCommand) {
    return Response.json({ error: "Command cannot be empty" }, { status: 400 });
  }

  const sessionContext = await requireOwnedSessionWithSandboxGuard({
    userId: authResult.userId,
    sessionId,
    sandboxGuard: hasRuntimeSandboxState,
    sandboxErrorMessage: "Sandbox is not running",
  });
  if (!sessionContext.ok) {
    return sessionContext.response;
  }

  const { sessionRecord } = sessionContext;
  if (!sessionRecord.sandboxState) {
    return Response.json({ error: "Sandbox state missing" }, { status: 400 });
  }

  const rawId = (body as Record<string, unknown>)?.commandId;
  if (rawId !== undefined && !isTerminalRequestId(rawId))
    return Response.json(
      { error: "Invalid terminal command ID" },
      { status: 400 },
    );
  const terminalRequestId =
    sessionRecord.sandboxState.type === "boxd" && isTerminalRequestId(rawId)
      ? rawId
      : undefined;
  const controller = new AbortController();
  const onRequestAbort = () => controller.abort();
  req.signal.addEventListener("abort", onRequestAbort, { once: true });
  if (req.signal.aborted) controller.abort();
  let release: (() => Promise<void>) | undefined;
  try {
    release = await acquireWorkspaceOperation(
      sessionRecord,
      "terminal",
      terminalRequestId,
    );
    const sandbox = await connectSandbox(sessionRecord.sandboxState, {
      lightweight: true,
      ...(terminalRequestId
        ? {
            hooks: {
              onCommandStart: async (info) => {
                try {
                  if (
                    await attachTerminalProviderCommand(
                      sessionId,
                      terminalRequestId,
                      info.cmdId,
                    )
                  )
                    controller.abort();
                } catch {
                  controller.abort();
                }
              },
            },
          }
        : {}),
    });
    const rawCwd = (body as Record<string, unknown>)?.cwd;
    const targetCwd =
      typeof rawCwd === "string" && rawCwd.trim().length > 0
        ? rawCwd.trim()
        : sandbox.workingDirectory;

    const result = await sandbox.exec(rawCommand, targetCwd, 60_000, {
      signal: controller.signal,
    });

    return Response.json({
      success: result.success,
      exitCode: result.exitCode,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      cwd: targetCwd,
      truncated: Boolean(result.truncated),
    } satisfies TerminalExecResponse);
  } catch (error) {
    if (error instanceof WorkspaceOperationBusyError)
      return Response.json({ error: error.message }, { status: 409 });
    console.error("Failed to execute terminal command:", error);
    return Response.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to execute command",
      },
      { status: 500 },
    );
  } finally {
    req.signal.removeEventListener("abort", onRequestAbort);
    await release?.();
  }
}

/** Explicit remote cancellation for the exact session-owned terminal request.
 * Separate from browser fetch cancellation; never targets another operation. */
export async function DELETE(req: Request, context: RouteContext) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;
  const { sessionId } = await context.params;
  const commandId = new URL(req.url).searchParams.get("commandId");
  if (!isTerminalRequestId(commandId))
    return Response.json(
      { error: "Invalid terminal command ID" },
      { status: 400 },
    );
  const owned = await requireOwnedSessionWithSandboxGuard({
    userId: auth.userId,
    sessionId,
    sandboxGuard: hasRuntimeSandboxState,
    sandboxErrorMessage: "Sandbox not running",
  });
  if (!owned.ok) return owned.response;
  if (owned.sessionRecord.sandboxState?.type !== "boxd")
    return Response.json(
      {
        error:
          "Remote terminal cancellation is not supported for this provider",
      },
      { status: 409 },
    );
  const pending = await requestTerminalCancellation(sessionId, commandId);
  if (!pending)
    return Response.json(
      { error: "Terminal command not active" },
      { status: 409 },
    );
  const remoteId = pending.active?.remoteCmdId;
  if (!remoteId) return Response.json({ requested: true, pending: true });
  if (
    pending.state?.type !== "boxd" ||
    !/^boxd_[0-9]+_[a-z0-9]+$/.test(remoteId)
  )
    return Response.json(
      { error: "Terminal command state unavailable" },
      { status: 409 },
    );
  try {
    const sandbox = await connectSandbox({
      state: pending.state,
      options: { lightweight: true, createIfMissing: false },
    });
    if (!sandbox.killCommand)
      return Response.json(
        { error: "Remote cancellation is unavailable" },
        { status: 409 },
      );
    await sandbox.killCommand(remoteId);
    return Response.json({ requested: true, pending: false });
  } catch {
    return Response.json(
      { error: "Could not confirm remote cancellation request; retry" },
      { status: 503 },
    );
  }
}
