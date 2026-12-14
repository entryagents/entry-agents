"use client";

import type { UIMessage } from "ai";
import {
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Globe,
  Loader2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOptionalGitPanel } from "../git-panel-context";

type BrowserActivity = {
  id: string;
  active: boolean;
  label: string;
  url: string | null;
};

function formatHost(raw: string): string {
  try {
    return new URL(raw).hostname.replace(/^www\./, "");
  } catch {
    return raw;
  }
}

function getLatestBrowserActivity(
  messages: UIMessage[],
  isStreaming: boolean,
): BrowserActivity | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant" || !Array.isArray(msg.parts)) continue;
    for (let j = msg.parts.length - 1; j >= 0; j--) {
      const part = msg.parts[j] as {
        type?: string;
        toolCallId?: string;
        toolName?: string;
        state?: string;
        input?: Record<string, unknown>;
      };
      const isBrowser =
        part?.type === "tool-browser" || part?.toolName === "browser";
      if (!isBrowser) continue;

      const input = part.input ?? {};
      const url = typeof input.url === "string" ? input.url : null;
      const action = typeof input.action === "string" ? input.action : "";
      const active =
        isStreaming &&
        part.state !== "output-available" &&
        part.state !== "output-error";
      const label = url
        ? formatHost(url)
        : action
          ? action.replaceAll("_", " ")
          : "Live browser";
      return {
        id: part.toolCallId ?? `${msg.id}-${j}`,
        active,
        label,
        url,
      };
    }
    // Only inspect the latest assistant message so old turns don't re-open the dock.
    break;
  }
  return null;
}

export function LiveBrowserDock({
  sessionId,
  messages,
  isStreaming,
}: {
  sessionId: string;
  messages: UIMessage[];
  isStreaming: boolean;
}) {
  const gitPanel = useOptionalGitPanel();
  const activity = useMemo(
    () => getLatestBrowserActivity(messages, isStreaming),
    [messages, isStreaming],
  );

  const [expanded, setExpanded] = useState(false);
  const [dismissedId, setDismissedId] = useState<string | null>(null);
  const [frame, setFrame] = useState<{
    image: string;
    mimeType: string;
    url: string | null;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const inFlightRef = useRef(false);

  const fetchFrame = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setLoading(true);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/agent-browser`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "frame" }),
      });
      if (!res.ok) return;
      const data = (await res.json()) as {
        ok?: boolean;
        image?: string;
        mimeType?: string;
        url?: string | null;
      };
      if (data.ok && data.image) {
        setFrame({
          image: data.image,
          mimeType: data.mimeType ?? "image/jpeg",
          url: data.url ?? null,
        });
      }
    } catch {
      // Ignore transient frame poll errors
    } finally {
      inFlightRef.current = false;
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    if (!expanded || !activity) return;
    void fetchFrame();
    const interval = window.setInterval(() => {
      void fetchFrame();
    }, 2500);
    return () => window.clearInterval(interval);
  }, [expanded, activity, fetchFrame]);

  if (!activity || dismissedId === activity.id) {
    return null;
  }

  const handleOpenWorkspace = () => {
    if (!gitPanel) return;
    gitPanel.setGitPanelTab("preview");
    gitPanel.setActiveWorkspaceTab("preview");
    gitPanel.setGitPanelOpen(true);
  };

  return (
    <div className="mb-2 overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex h-9 items-center justify-between gap-2 px-3 text-xs">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left text-foreground"
        >
          {activity.active ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
          ) : (
            <Globe
              className="size-3.5 shrink-0 text-muted-foreground"
              strokeWidth={1.6}
            />
          )}
          <span className="font-medium">
            {activity.active ? "Browsing" : "Browser"}
          </span>
          <span className="truncate font-mono text-[11px] text-muted-foreground">
            {frame?.url ? formatHost(frame.url) : activity.label}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-border/70 bg-background px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-muted"
          >
            <span>{expanded ? "Hide" : "Watch"}</span>
            {expanded ? (
              <ChevronDown className="size-3" strokeWidth={1.7} />
            ) : (
              <ChevronUp className="size-3" strokeWidth={1.7} />
            )}
          </button>
          {gitPanel ? (
            <button
              type="button"
              onClick={handleOpenWorkspace}
              aria-label="Open full browser in workspace"
              title="Open full browser in workspace"
              className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <ExternalLink className="size-3" strokeWidth={1.7} />
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => setDismissedId(activity.id)}
            aria-label="Dismiss browser preview"
            className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="size-3" strokeWidth={1.7} />
          </button>
        </div>
      </div>

      {expanded ? (
        <div className="border-t border-border/60 bg-background">
          {frame ? (
            /* oxlint-disable @next/next/no-img-element */
            <img
              src={`data:${frame.mimeType};base64,${frame.image}`}
              alt="Live agent browser"
              className="block max-h-64 w-full object-cover object-top"
            />
          ) : (
            <div className="flex h-36 items-center justify-center gap-2 text-xs text-muted-foreground">
              {loading ? (
                <>
                  <Loader2 className="size-3.5 animate-spin" />
                  <span>Loading live view…</span>
                </>
              ) : (
                <span>Waiting for browser frame…</span>
              )}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
