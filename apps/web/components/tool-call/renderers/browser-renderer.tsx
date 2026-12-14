"use client";

import { Eye, Globe } from "lucide-react";
import type { ToolRenderState } from "@/app/lib/render-tool";
import { useOptionalGitPanel } from "@/app/sessions/[sessionId]/chats/[chatId]/git-panel-context";
import { ToolLayout } from "../tool-layout";

function formatHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, "");
  } catch {
    return rawUrl;
  }
}

function summarizeBrowserAction(
  input: Record<string, unknown> | undefined,
): string {
  if (!input) return "Browsing…";
  const action = typeof input.action === "string" ? input.action : "";
  const url = typeof input.url === "string" ? input.url : "";
  const target = typeof input.target === "string" ? input.target : "";

  switch (action) {
    case "open":
    case "tabs_open":
      return url ? `Open ${formatHost(url)}` : "Open page";
    case "click":
    case "dblclick":
      return target ? `Click ${target}` : "Click element";
    case "fill":
    case "type":
      // Never echo raw typed values in chat (may contain credentials).
      return target ? `Fill ${target}` : "Type into field";
    case "scroll":
      return target ? `Scroll ${target}` : "Scroll page";
    case "snapshot":
    case "snapshot_delta":
    case "snapshot_full":
      return "Inspect page";
    case "screenshot":
    case "screenshot_annotated":
      return "Capture screenshot";
    case "get_text":
    case "read":
      return url ? `Read ${formatHost(url)}` : "Read page";
    case "back":
      return "Go back";
    case "forward":
      return "Go forward";
    case "reload":
      return "Reload page";
    case "wait":
      return "Wait for page";
    default:
      return action ? action.replaceAll("_", " ") : "Browsing…";
  }
}

export function BrowserToolRenderer({
  part,
  state,
  onApprove,
  onDeny,
}: {
  part: { input?: unknown; state?: string };
  state: ToolRenderState;
  onApprove?: (id: string) => void;
  onDeny?: (id: string, reason?: string) => void;
}) {
  const gitPanel = useOptionalGitPanel();
  const input =
    part.input && typeof part.input === "object"
      ? (part.input as Record<string, unknown>)
      : undefined;
  const summary = summarizeBrowserAction(input);
  const isLive =
    part.state !== "output-available" && part.state !== "output-error";

  const handleWatch = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!gitPanel) return;
    gitPanel.setGitPanelTab("preview");
    gitPanel.setActiveWorkspaceTab("preview");
    gitPanel.setGitPanelOpen(true);
  };

  const meta = gitPanel ? (
    <button
      type="button"
      onClick={handleWatch}
      className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-background px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors duration-150 hover:bg-muted"
    >
      <Eye
        className="size-3 shrink-0 text-muted-foreground"
        strokeWidth={1.7}
      />
      <span>{isLive ? "Watch live" : "Open browser"}</span>
    </button>
  ) : part.state === "output-available" ? (
    "Done"
  ) : undefined;

  return (
    <ToolLayout
      name="Browser"
      icon={<Globe className="h-3.5 w-3.5" />}
      summary={summary}
      meta={meta}
      state={state}
      onApprove={onApprove}
      onDeny={onDeny}
    />
  );
}
