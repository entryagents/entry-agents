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

type RouteContext = {
  params: Promise<{ sessionId: string }>;
};

export type AgentBrowserFrameResponse = {
  ok: boolean;
  image?: string;
  url?: string | null;
  error?: string;
};

/**
 * Drives the same `agent-browser` session the agent uses, so the user can
 * watch live frames and click, scroll, type or navigate alongside the agent.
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
      { ok: false, error: "That address cannot be opened" },
      { status: 400 },
    );
  }

  const sessionContext = await requireOwnedSessionWithSandboxGuard({
    userId: authResult.userId,
    sessionId,
    sandboxGuard: hasRuntimeSandboxState,
    sandboxErrorMessage: "Sandbox is not running",
  });
  if (!sessionContext.ok) return sessionContext.response;

  const { sessionRecord } = sessionContext;
  if (!sessionRecord.sandboxState) {
    return Response.json(
      { ok: false, error: "Sandbox state missing" },
      { status: 400 },
    );
  }

  try {
    const sandbox = await connectSandbox(sessionRecord.sandboxState, {
      lightweight: true,
    });
    const result = await sandbox.exec(
      command,
      sandbox.workingDirectory,
      parsed.data.op === "open" ? 45_000 : 15_000,
    );

    if (parsed.data.op === "frame") {
      const frame = parseFrameOutput(result.stdout ?? "");
      if (!frame) {
        return Response.json({
          ok: false,
          error: "No browser page yet. Enter an address to open one.",
        } satisfies AgentBrowserFrameResponse);
      }
      return Response.json({
        ok: true,
        ...frame,
      } satisfies AgentBrowserFrameResponse);
    }

    return Response.json({
      ok: result.success,
      error: result.success
        ? undefined
        : (result.stderr ?? "Command failed").slice(0, 300),
    } satisfies AgentBrowserFrameResponse);
  } catch (error) {
    console.error("Live browser command failed:", error);
    return Response.json(
      {
        ok: false,
        error: "Could not reach the workspace browser",
      } satisfies AgentBrowserFrameResponse,
      { status: 500 },
    );
  }
}
