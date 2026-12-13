"use client";

import type { UIMessage } from "ai";
import {
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  Globe,
  Loader2,
  Lock,
  Monitor,
  RotateCw,
  Smartphone,
  Terminal,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { DevServerControls } from "../hooks/use-dev-server";
import {
  type AgentBrowserHandle,
  AgentBrowserView,
} from "./agent-browser-view";
import {
  extractAgentBrowserCommands,
  resolveBrowserUrlForPreview,
} from "./browser-tabs-sync";
import { normalizeBrowserAddress } from "./sable-rail-helpers";

type WorkspacePreviewTabProps = {
  devServer: DevServerControls;
  sessionId: string;
  messages?: UIMessage[];
  previewDeploymentTargetUrl?: string | null;
  isDeploymentStale?: boolean;
  isDeploymentFailed?: boolean;
  canRun?: boolean;
  onMentionInChat?: (mention: string) => void;
};

/**
 * Clean workspace browser powered purely by `agent-browser`.
 * Single-row toolbar with navigation, address bar, desktop/mobile viewport
 * toggle, console toggle, and open-external link.
 */
export function WorkspacePreviewTab({
  devServer,
  sessionId,
  messages = [],
  previewDeploymentTargetUrl,
  canRun = true,
}: WorkspacePreviewTabProps) {
  const [device, setDevice] = useState<"desktop" | "mobile">("desktop");
  const [showConsole, setShowConsole] = useState(false);
  const [currentUrl, setCurrentUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [draftUrl, setDraftUrl] = useState("");
  const [editingAddress, setEditingAddress] = useState(false);

  const browserRef = useRef<AgentBrowserHandle | null>(null);
  const autoStartedRef = useRef(false);
  const seenCmdIdsRef = useRef<Set<string>>(new Set());

  const devServerUrl =
    devServer.state.status === "ready" ? devServer.state.info.url : null;
  const initialUrl = devServerUrl ?? previewDeploymentTargetUrl ?? null;

  // Auto-start workspace dev server once when idle so local apps open automatically.
  useEffect(() => {
    if (
      autoStartedRef.current ||
      !canRun ||
      devServer.state.status !== "idle"
    ) {
      return;
    }
    autoStartedRef.current = true;
    void devServer.handlePrimaryAction();
  }, [canRun, devServer]);

  // Keep address bar synced when the agent opens a URL with its browser tool.
  useEffect(() => {
    const commands = extractAgentBrowserCommands(messages);
    for (const cmd of commands) {
      if (seenCmdIdsRef.current.has(cmd.toolCallId)) continue;
      seenCmdIdsRef.current.add(cmd.toolCallId);
      const resolved = resolveBrowserUrlForPreview(cmd.url, devServerUrl);
      if (resolved) {
        setCurrentUrl(resolved);
      }
    }
  }, [messages, devServerUrl]);

  const activeUrl = currentUrl ?? initialUrl;

  const handleSubmitAddress = (e: React.FormEvent) => {
    e.preventDefault();
    const normalized = normalizeBrowserAddress(draftUrl);
    if (!normalized) {
      toast.error("Enter a valid web address");
      return;
    }
    setEditingAddress(false);
    setCurrentUrl(normalized);
    browserRef.current?.openUrl(normalized);
  };

  const handleToggleDevice = () => {
    const next = device === "desktop" ? "mobile" : "desktop";
    setDevice(next);
    browserRef.current?.setDevice(next);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Single clean browser bar (4px grid, zero clutter) */}
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-border bg-background px-2">
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => browserRef.current?.nav("back")}
            aria-label="Back"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" strokeWidth={1.6} />
          </button>
          <button
            type="button"
            onClick={() => browserRef.current?.nav("forward")}
            aria-label="Forward"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground"
          >
            <ArrowRight className="size-3.5" strokeWidth={1.6} />
          </button>
          <button
            type="button"
            onClick={() => browserRef.current?.nav("reload")}
            aria-label="Reload"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground"
          >
            {busy ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <RotateCw className="size-3.5" strokeWidth={1.6} />
            )}
          </button>
        </div>

        <form
          onSubmit={handleSubmitAddress}
          className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-border bg-muted/25 px-2.5 focus-within:border-foreground/30 focus-within:bg-background"
        >
          {activeUrl?.startsWith("https://") ? (
            <Lock
              className="size-3 shrink-0 text-muted-foreground"
              strokeWidth={1.6}
            />
          ) : (
            <Globe
              className="size-3.5 shrink-0 text-muted-foreground"
              strokeWidth={1.5}
            />
          )}
          <input
            type="text"
            value={editingAddress ? draftUrl : (activeUrl ?? "")}
            placeholder="Enter URL (e.g. entry-agents.dev)"
            aria-label="Browser address"
            onFocus={() => {
              setDraftUrl(activeUrl ?? "");
              setEditingAddress(true);
            }}
            onBlur={() => setEditingAddress(false)}
            onChange={(e) => setDraftUrl(e.target.value)}
            className="min-w-0 flex-1 bg-transparent font-mono text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
        </form>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={handleToggleDevice}
            aria-label={
              device === "desktop"
                ? "Switch to mobile viewport"
                : "Switch to desktop viewport"
            }
            title={device === "desktop" ? "Mobile view" : "Desktop view"}
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground"
          >
            {device === "desktop" ? (
              <Smartphone className="size-3.5" strokeWidth={1.6} />
            ) : (
              <Monitor className="size-3.5" strokeWidth={1.6} />
            )}
          </button>

          <button
            type="button"
            onClick={() => setShowConsole((v) => !v)}
            aria-label="Toggle console"
            title="Console"
            className={`inline-flex size-7 items-center justify-center rounded-md transition-colors duration-150 ${
              showConsole
                ? "bg-muted text-foreground"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
            }`}
          >
            <Terminal className="size-3.5" strokeWidth={1.6} />
          </button>

          {activeUrl ? (
            <button
              type="button"
              onClick={() =>
                window.open(activeUrl, "_blank", "noopener,noreferrer")
              }
              aria-label="Open in new tab"
              title="Open in new tab"
              className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground"
            >
              <ExternalLink className="size-3.5" strokeWidth={1.6} />
            </button>
          ) : null}
        </div>
      </div>

      <AgentBrowserView
        ref={browserRef}
        sessionId={sessionId}
        initialUrl={initialUrl}
        devServerUrl={devServerUrl}
        showConsole={showConsole}
        onUrlChange={(nextUrl) => {
          if (nextUrl) setCurrentUrl(nextUrl);
        }}
        onBusyChange={setBusy}
      />
    </div>
  );
}
