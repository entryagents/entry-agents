"use client";

import { Globe } from "lucide-react";
import type { ToolRenderState } from "@/app/lib/render-tool";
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
  const input =
    part.input && typeof part.input === "object"
      ? (part.input as Record<string, unknown>)
      : undefined;
  const summary = summarizeBrowserAction(input);
  const meta = part.state === "output-available" ? "Done" : undefined;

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
