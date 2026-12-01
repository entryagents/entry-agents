import type { UIMessage } from "ai";

export interface BrowserTabItem {
  id: string;
  url: string;
  label: string;
  openedByAgent?: boolean;
}

export interface AgentBrowserCommand {
  toolCallId: string;
  action: "open" | "tabs_open" | "tabs_close" | "reload" | "back" | "forward";
  url?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Extracts browser navigation commands issued by the agent from chat messages
 * so the Workspace Browser pane can mirror them as live tabs.
 */
export function extractAgentBrowserCommands(
  messages: UIMessage[],
): AgentBrowserCommand[] {
  const commands: AgentBrowserCommand[] = [];

  for (const msg of messages) {
    if (msg.role !== "assistant" || !Array.isArray(msg.parts)) continue;
    for (const rawPart of msg.parts) {
      const part: unknown = rawPart;
      if (!isRecord(part)) continue;
      const partType = typeof part.type === "string" ? part.type : "";
      const toolName =
        partType === "tool-browser"
          ? "browser"
          : partType === "dynamic-tool" && part.toolName === "browser"
            ? "browser"
            : null;
      if (!toolName) continue;

      const toolCallId =
        typeof part.toolCallId === "string" ? part.toolCallId : "";
      const input = isRecord(part.input) ? part.input : null;
      if (!toolCallId || !input) continue;

      const action = input.action;
      if (
        action === "open" ||
        action === "tabs_open" ||
        action === "tabs_close" ||
        action === "reload" ||
        action === "back" ||
        action === "forward"
      ) {
        const url =
          typeof input.url === "string" && input.url.trim().length > 0
            ? input.url.trim()
            : undefined;
        commands.push({ toolCallId, action, url });
      }
    }
  }

  return commands;
}

/**
 * Maps a sandbox-local URL (`http://127.0.0.1:3000/foo`, `index.html`) onto
 * the session's live HTTPS preview origin when available.
 */
export function resolveBrowserUrlForPreview(
  rawUrl: string | undefined,
  devServerUrl: string | null,
): string | null {
  if (!rawUrl || !rawUrl.trim()) {
    return devServerUrl;
  }

  const trimmed = rawUrl.trim();
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(trimmed)) {
    if (!devServerUrl) return trimmed;
    try {
      const parsed = new URL(trimmed);
      const base = new URL(devServerUrl);
      return `${base.origin}${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return devServerUrl;
    }
  }

  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }

  // Workspace-relative HTML file path
  if (devServerUrl) {
    try {
      const base = new URL(devServerUrl);
      const cleanPath = trimmed.replace(/^\/+/, "");
      return `${base.origin}/${cleanPath}`;
    } catch {
      return devServerUrl;
    }
  }

  return null;
}

export function formatBrowserTabLabel(
  url: string,
  devServerUrl: string | null,
): string {
  if (!url) return "New tab";
  if (devServerUrl && url.startsWith(devServerUrl)) {
    const rest = url.slice(devServerUrl.length);
    return rest && rest !== "/" ? rest : "App preview";
  }
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.hostname}${path}`.slice(0, 28);
  } catch {
    return url.slice(0, 28);
  }
}
