import { connectSandbox } from "@entry-agents/sandbox";
import {
  requireAuthenticatedUser,
  requireOwnedSessionWithSandboxGuard,
} from "@/app/api/sessions/_lib/session-context";
import {
  agentBrowserOpSchema,
  buildAgentBrowserCommand,
  parseFrameOutput,
} from "@/lib/preview/agent-browser-commands";
import { hasRuntimeSandboxState } from "@/lib/sandbox/utils";
import {
  acquireWorkspaceOperation,
  WorkspaceOperationBusyError,
} from "@/lib/sandbox/workspace-operation-lease";

type RouteContext = {
  params: Promise<{ sessionId: string }>;
};

export type AgentBrowserFrameResponse = {
  ok: boolean;
  image?: string;
  mimeType?: "image/jpeg" | "image/png";
  url?: string | null;
  output?: string;
  error?: string;
};

/**
 * Drives the sandbox's `agent-browser` session directly. Every navigation or
 * interaction returns the updated frame in a single sandbox round-trip.
 */
export async function POST(req: Request, context: RouteContext) {
  const authResult = await requireAuthenticatedUser();
  if (!authResult.ok) return authResult.response;

  const { sessionId } = await context.params;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json(
      { ok: false, error: "Invalid JSON body" },
      { status: 400 },
    );
  }
  const parsed = agentBrowserOpSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { ok: false, error: "Invalid operation" },
      { status: 400 },
    );
  }
  const command = buildAgentBrowserCommand(parsed.data);
  if (!command) {
    return Response.json(
      { ok: false, error: "Enter a valid web address" },
      { status: 400 },
    );
  }

  const sessionContext = await requireOwnedSessionWithSandboxGuard({
    userId: authResult.userId,
    sessionId,
    sandboxGuard: hasRuntimeSandboxState,
    sandboxErrorMessage: "Sandbox is not running yet",
  });
  if (!sessionContext.ok) return sessionContext.response;

  const { sessionRecord } = sessionContext;
  if (!sessionRecord.sandboxState) {
    return Response.json(
      { ok: false, error: "Sandbox state missing" },
      { status: 400 },
    );
  }

  // Passive UI polling must never wake an idle VM or create a workspace
  // when its stored provider handle no longer exists. Manual operations
  // are writers (navigation/click can trigger downloads or app changes).
  const passive = parsed.data.op === "frame" || parsed.data.op === "console";
  if (
    sessionRecord.lifecycleState === "hibernating" ||
    sessionRecord.lifecycleRunId?.startsWith("verified-cleanup:")
  ) {
    return Response.json(
      { ok: false, error: "Workspace is backing up; retry shortly" },
      { status: 409 },
    );
  }
  let release: (() => Promise<void>) | undefined;
  try {
    if (!passive) {
      release = await acquireWorkspaceOperation(
        sessionRecord,
        "browser-preview",
      );
    }
    const sandbox = await connectSandbox(sessionRecord.sandboxState, {
      lightweight: true,
      resume: !passive,
      createIfMissing: false,
    });
    const timeoutMs = parsed.data.op === "open" ? 45_000 : 18_000;
    const result = await sandbox.exec(
      command,
      sandbox.workingDirectory,
      timeoutMs,
    );

    if (parsed.data.op === "console") {
      return Response.json({
        ok: result.success,
        output: (result.stdout ?? "").trim().slice(0, 16_000),
        error: result.success
          ? undefined
          : (result.stderr ?? "Could not read console").trim().slice(0, 300),
      } satisfies AgentBrowserFrameResponse);
    }

    const frame = parseFrameOutput(result.stdout ?? "");
    if (frame) {
      return Response.json({
        ok: true,
        ...frame,
      } satisfies AgentBrowserFrameResponse);
    }

    const detail = (result.stderr || result.stdout || "").trim().slice(0, 300);
    return Response.json({
      ok: false,
      error:
        detail ||
        (parsed.data.op === "frame"
          ? "No page open yet. Enter a URL above to browse."
          : "Could not load page"),
    } satisfies AgentBrowserFrameResponse);
  } catch (error) {
    if (error instanceof WorkspaceOperationBusyError) {
      return Response.json(
        { ok: false, error: error.message },
        { status: 409 },
      );
    }
    console.error("Live browser command failed:", error);
    return Response.json(
      {
        ok: false,
        error: "Could not reach the workspace browser",
      } satisfies AgentBrowserFrameResponse,
      { status: 500 },
    );
  } finally {
    await release?.();
  }
}
