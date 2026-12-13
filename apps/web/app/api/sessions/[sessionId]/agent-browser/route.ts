import { connectSandbox } from "@entry-agents/sandbox";
import {
  requireAuthenticatedUser,
  requireOwnedSessionWithSandboxGuard,
} from "@/app/api/sessions/_lib/session-context";
import {
  type AgentBrowserTabInfo,
  agentBrowserOpSchema,
  buildAgentBrowserCommand,
  parseFrameOutput,
  parseTabsOutput,
} from "@/lib/preview/agent-browser-commands";
import { hasRuntimeSandboxState } from "@/lib/sandbox/utils";

type RouteContext = {
  params: Promise<{ sessionId: string }>;
};

export type AgentBrowserFrameResponse = {
  ok: boolean;
  image?: string;
  mimeType?: "image/jpeg" | "image/png";
  url?: string | null;
  title?: string | null;
  output?: string;
  tabs?: AgentBrowserTabInfo[];
  error?: string;
};

const TEXT_OUTPUT_OPS = new Set([
  "snapshot",
  "console",
  "errors",
  "network",
  "cookies",
  "storage",
  "pdf",
  "eval",
]);

/**
 * Drives the same `agent-browser` session the agent uses, so the user can
 * watch live frames, manage tabs, inspect accessibility @refs, console,
 * network, storage, and control the browser alongside the agent.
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
    const timeoutMs =
      parsed.data.op === "open" ||
      parsed.data.op === "screenshot_annotated" ||
      parsed.data.op === "pdf"
        ? 45_000
        : 15_000;
    const result = await sandbox.exec(
      command,
      sandbox.workingDirectory,
      timeoutMs,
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
        mimeType: "image/jpeg",
        ...frame,
      } satisfies AgentBrowserFrameResponse);
    }

    if (parsed.data.op === "screenshot_annotated") {
      const b64 = (result.stdout ?? "").trim();
      if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64) || b64.length < 100) {
        return Response.json({
          ok: false,
          error: (
            result.stderr ?? "Could not capture annotated screenshot"
          ).slice(0, 300),
        } satisfies AgentBrowserFrameResponse);
      }
      return Response.json({
        ok: true,
        image: b64,
        mimeType: "image/png",
      } satisfies AgentBrowserFrameResponse);
    }

    if (parsed.data.op === "tabs_list") {
      return Response.json({
        ok: result.success,
        tabs: parseTabsOutput(result.stdout ?? ""),
        output: (result.stdout ?? "").slice(0, 8_000),
        error: result.success
          ? undefined
          : (result.stderr ?? "Could not list tabs").slice(0, 300),
      } satisfies AgentBrowserFrameResponse);
    }

    if (TEXT_OUTPUT_OPS.has(parsed.data.op)) {
      return Response.json({
        ok: result.success,
        output: (result.stdout ?? "").slice(0, 24_000),
        error: result.success
          ? undefined
          : (result.stderr ?? "Command failed").slice(0, 300),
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
