"use client";

import type { UIMessage } from "ai";
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Camera,
  Check,
  Copy,
  ExternalLink,
  FileDown,
  Globe,
  Laptop,
  Loader2,
  Lock,
  Monitor,
  Moon,
  MoreHorizontal,
  MousePointer2,
  Play,
  RotateCw,
  Smartphone,
  Square,
  Sun,
  Tablet,
  Terminal,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  formatErrorForChat,
  formatPickedForChat,
} from "@/lib/preview/bridge-messages";
import type { DevServerControls } from "../hooks/use-dev-server";
import {
  type AgentBrowserHandle,
  AgentBrowserView,
} from "./agent-browser-view";
import {
  extractAgentBrowserCommands,
  resolveBrowserUrlForPreview,
} from "./browser-tabs-sync";
import { PreviewDevtools } from "./preview-devtools";
import {
  isLocalPreviewUrl,
  normalizeBrowserAddress,
  type PreviewDeviceMode,
} from "./sable-rail-helpers";
import { usePreviewInspector } from "./use-preview-inspector";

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

type BrowserEngine = "agent" | "preview";

const DEVICE_MAX_WIDTH: Record<PreviewDeviceMode, string | undefined> = {
  desktop: undefined,
  tablet: "768px",
  phone: "390px",
};

/**
 * Unified workspace browser built around `agent-browser` (real headless Chrome
 * in the sandbox) alongside a fast local iframe preview with proxy DevTools.
 * Both engines share one single-row address/control bar on a 4px grid.
 */
export function WorkspacePreviewTab({
  devServer,
  sessionId,
  messages = [],
  previewDeploymentTargetUrl,
  canRun = true,
  onMentionInChat,
}: WorkspacePreviewTabProps) {
  const [engine, setEngine] = useState<BrowserEngine>("agent");
  const [device, setDevice] = useState<PreviewDeviceMode>("desktop");
  const [colorScheme, setColorScheme] = useState<"light" | "dark">("light");
  const [showDevtools, setShowDevtools] = useState(false);

  // Shared address bar state
  const [previewHistory, setPreviewHistory] = useState<string[]>([]);
  const [previewHistoryIdx, setPreviewHistoryIdx] = useState(-1);
  const [previewNonce, setPreviewNonce] = useState(0);
  const [agentUrl, setAgentUrl] = useState<string | null>(null);
  const [agentBusy, setAgentBusy] = useState(false);

  const [draftUrl, setDraftUrl] = useState("");
  const [editingAddress, setEditingAddress] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const agentRef = useRef<AgentBrowserHandle | null>(null);
  const autoStartedRef = useRef(false);
  const seenAgentCmdIdsRef = useRef<Set<string>>(new Set());

  const devServerUrl =
    devServer.state.status === "ready" ? devServer.state.info.url : null;
  const fallbackUrl = devServerUrl ?? previewDeploymentTargetUrl ?? null;

  // Auto-start the workspace dev server once when the browser tab opens.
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

  const previewCurrentUrl =
    previewHistoryIdx >= 0
      ? (previewHistory[previewHistoryIdx] ?? null)
      : fallbackUrl;

  const activeUrl =
    engine === "agent" ? (agentUrl ?? fallbackUrl) : previewCurrentUrl;

  const pushPreviewUrl = useCallback(
    (rawUrl: string) => {
      const normalized = normalizeBrowserAddress(rawUrl);
      if (!normalized) return;
      setPreviewHistory((prev) => {
        const next = [...prev.slice(0, previewHistoryIdx + 1), normalized];
        setPreviewHistoryIdx(next.length - 1);
        return next;
      });
    },
    [previewHistoryIdx],
  );

  // Seed preview history when dev server comes online.
  useEffect(() => {
    if (fallbackUrl && previewHistory.length === 0) {
      setPreviewHistory([fallbackUrl]);
      setPreviewHistoryIdx(0);
    }
  }, [fallbackUrl, previewHistory.length]);

  // Sync agent `browser` tool calls into the workspace browser.
  useEffect(() => {
    const commands = extractAgentBrowserCommands(messages);
    for (const cmd of commands) {
      if (seenAgentCmdIdsRef.current.has(cmd.toolCallId)) continue;
      seenAgentCmdIdsRef.current.add(cmd.toolCallId);

      const resolved = resolveBrowserUrlForPreview(cmd.url, devServerUrl);
      if (resolved) {
        setAgentUrl(resolved);
        if (engine === "preview") {
          if (isLocalPreviewUrl(resolved)) {
            pushPreviewUrl(resolved);
          } else {
            // External sites often block iframes — show them in real Agent Browser.
            setEngine("agent");
          }
        }
      }
    }
  }, [messages, devServerUrl, engine, pushPreviewUrl]);

  // Proxy bridge inspector for Preview iframe mode
  const inspector = usePreviewInspector({
    frameRef: iframeRef,
    enabled: engine === "preview" && Boolean(previewCurrentUrl),
    onNavigate: pushPreviewUrl,
    onPicked: (picked) => {
      if (!onMentionInChat) return;
      onMentionInChat(formatPickedForChat(picked, previewCurrentUrl ?? ""));
      toast.success(`Sent <${picked.tag}> to chat`);
    },
  });

  const previewErrorCount = useMemo(
    () =>
      inspector.events.filter(
        (e) =>
          e.type === "error" ||
          (e.type === "console" && e.level === "error") ||
          (e.type === "network" && (e.failed || e.status >= 400)),
      ).length,
    [inspector.events],
  );

  const iframeSrc = useMemo(() => {
    if (!previewCurrentUrl) return null;
    if (isLocalPreviewUrl(previewCurrentUrl)) {
      return `/api/preview-proxy?url=${encodeURIComponent(previewCurrentUrl)}&_r=${previewNonce}`;
    }
    return previewCurrentUrl;
  }, [previewCurrentUrl, previewNonce]);

  const handleNavigate = (raw: string) => {
    const normalized = normalizeBrowserAddress(raw);
    if (!normalized) {
      toast.error("Enter a valid http(s) address");
      return;
    }
    setEditingAddress(false);
    if (engine === "agent") {
      setAgentUrl(normalized);
      agentRef.current?.openUrl(normalized);
    } else {
      pushPreviewUrl(normalized);
    }
  };

  const handleSubmitAddress = (e: React.FormEvent) => {
    e.preventDefault();
    handleNavigate(draftUrl);
  };

  const handleBack = () => {
    if (engine === "agent") {
      agentRef.current?.nav("back");
    } else if (previewHistoryIdx > 0) {
      setPreviewHistoryIdx((idx) => idx - 1);
    }
  };

  const handleForward = () => {
    if (engine === "agent") {
      agentRef.current?.nav("forward");
    } else if (previewHistoryIdx < previewHistory.length - 1) {
      setPreviewHistoryIdx((idx) => idx + 1);
    }
  };

  const handleReload = () => {
    if (engine === "agent") {
      agentRef.current?.nav("reload");
    } else {
      setPreviewNonce((n) => n + 1);
    }
  };

  const handleDeviceChange = (next: PreviewDeviceMode) => {
    setDevice(next);
    if (engine === "agent") {
      agentRef.current?.setDevice(next);
    }
  };

  const handleToggleColorScheme = () => {
    const next = colorScheme === "light" ? "dark" : "light";
    setColorScheme(next);
    if (engine === "agent") {
      agentRef.current?.setColorScheme(next);
    }
  };

  const handleCopyUrl = async () => {
    if (!activeUrl) return;
    try {
      await navigator.clipboard.writeText(activeUrl);
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1500);
    } catch {
      toast.error("Could not copy address");
    }
  };

  const handleDebugWithAgent = () => {
    if (!onMentionInChat) return;
    onMentionInChat(
      `Inspect the current browser page (${activeUrl ?? "active workspace browser"}) using the browser tool, check console/network errors, and help debug any issues.`,
    );
  };

  const isLocal = activeUrl ? isLocalPreviewUrl(activeUrl) : false;
  const isDevRunning = devServer.state.status === "ready";
  const isDevStarting = devServer.state.status === "starting";
  const canPreviewBack = engine === "agent" || previewHistoryIdx > 0;
  const canPreviewForward =
    engine === "agent" || previewHistoryIdx < previewHistory.length - 1;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Unified single-row browser toolbar (4px grid, zero overflow) */}
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-border bg-background px-2">
        {/* Back / Forward / Reload */}
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={handleBack}
            disabled={!canPreviewBack}
            aria-label="Back"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground disabled:opacity-35"
          >
            <ArrowLeft className="size-3.5" strokeWidth={1.6} />
          </button>
          <button
            type="button"
            onClick={handleForward}
            disabled={!canPreviewForward}
            aria-label="Forward"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground disabled:opacity-35"
          >
            <ArrowRight className="size-3.5" strokeWidth={1.6} />
          </button>
          <button
            type="button"
            onClick={handleReload}
            aria-label="Reload"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground"
          >
            {agentBusy && engine === "agent" ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <RotateCw className="size-3.5" strokeWidth={1.6} />
            )}
          </button>
        </div>

        {/* Unified Address Bar */}
        <form
          onSubmit={handleSubmitAddress}
          className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-border bg-muted/25 px-2.5 focus-within:border-foreground/30 focus-within:bg-background"
        >
          {isLocal ? (
            <Laptop
              className="size-3.5 shrink-0 text-muted-foreground"
              strokeWidth={1.5}
            />
          ) : activeUrl?.startsWith("https://") ? (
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
            placeholder="Enter URL or localhost…"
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

        {/* Engine Switcher: Agent Browser vs Fast Preview */}
        <div
          className="flex shrink-0 items-center rounded-lg border border-border bg-muted/30 p-0.5"
          role="tablist"
          aria-label="Browser engine"
        >
          <button
            type="button"
            role="tab"
            aria-selected={engine === "agent"}
            onClick={() => setEngine("agent")}
            title="Real headless Chrome driven by agent-browser (loads any site)"
            className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium transition-colors duration-150 ${
              engine === "agent"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Bot className="size-3" strokeWidth={1.6} />
            <span className="hidden sm:inline">Agent</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={engine === "preview"}
            onClick={() => setEngine("preview")}
            title="Fast local dev server iframe preview"
            className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium transition-colors duration-150 ${
              engine === "preview"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Monitor className="size-3" strokeWidth={1.6} />
            <span className="hidden sm:inline">Preview</span>
          </button>
        </div>

        {/* Device Preset Switcher (hidden on narrow mobile, available in menu too) */}
        <div className="hidden shrink-0 items-center gap-0.5 md:flex">
          {(
            [
              { id: "desktop", icon: Monitor, label: "Desktop viewport" },
              { id: "tablet", icon: Tablet, label: "Tablet viewport" },
              { id: "phone", icon: Smartphone, label: "Phone viewport" },
            ] as const
          ).map(({ id, icon: Icon, label }) => (
            <button
              key={id}
              type="button"
              onClick={() => handleDeviceChange(id)}
              aria-label={label}
              title={label}
              className={`inline-flex size-7 items-center justify-center rounded-md transition-colors duration-150 ${
                device === id
                  ? "bg-muted text-foreground"
                  : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
              }`}
            >
              <Icon className="size-3.5" strokeWidth={1.6} />
            </button>
          ))}
        </div>

        {/* DevTools Toggle */}
        <button
          type="button"
          onClick={() => setShowDevtools((v) => !v)}
          aria-label="Toggle DevTools"
          title="DevTools (Elements, Console, Network, Storage)"
          className={`relative inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors duration-150 ${
            showDevtools
              ? "bg-muted text-foreground"
              : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
          }`}
        >
          <Terminal className="size-3.5" strokeWidth={1.6} />
          {engine === "preview" && previewErrorCount > 0 ? (
            <span className="absolute -top-0.5 -right-0.5 flex size-3.5 items-center justify-center rounded-full bg-destructive font-mono text-[9px] font-medium tabular-nums text-destructive-foreground">
              {previewErrorCount > 9 ? "9+" : previewErrorCount}
            </span>
          ) : null}
        </button>

        {/* Actions Menu */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Browser actions"
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground"
            >
              <MoreHorizontal className="size-4" strokeWidth={1.6} />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            {engine === "agent" ? (
              <>
                <DropdownMenuItem
                  onClick={() => agentRef.current?.captureAnnotated()}
                >
                  <Camera className="mr-2 size-3.5" strokeWidth={1.5} />
                  Annotated screenshot
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => agentRef.current?.savePdf()}>
                  <FileDown className="mr-2 size-3.5" strokeWidth={1.5} />
                  Export page as PDF
                </DropdownMenuItem>
                <DropdownMenuItem onClick={handleToggleColorScheme}>
                  {colorScheme === "light" ? (
                    <Moon className="mr-2 size-3.5" strokeWidth={1.5} />
                  ) : (
                    <Sun className="mr-2 size-3.5" strokeWidth={1.5} />
                  )}
                  Switch page to {colorScheme === "light" ? "dark" : "light"}
                </DropdownMenuItem>
              </>
            ) : (
              <DropdownMenuItem onClick={inspector.handleTogglePicker}>
                <MousePointer2 className="mr-2 size-3.5" strokeWidth={1.5} />
                {inspector.picking ? "Cancel element picker" : "Pick element"}
              </DropdownMenuItem>
            )}

            <DropdownMenuSeparator />

            <DropdownMenuItem onClick={() => handleDeviceChange("desktop")}>
              <Monitor className="mr-2 size-3.5" strokeWidth={1.5} />
              Desktop (1280px)
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => handleDeviceChange("tablet")}>
              <Tablet className="mr-2 size-3.5" strokeWidth={1.5} />
              Tablet (768px)
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => handleDeviceChange("phone")}>
              <Smartphone className="mr-2 size-3.5" strokeWidth={1.5} />
              Phone (390px)
            </DropdownMenuItem>

            <DropdownMenuSeparator />

            {onMentionInChat ? (
              <DropdownMenuItem onClick={handleDebugWithAgent}>
                <Bot className="mr-2 size-3.5" strokeWidth={1.5} />
                Debug page with agent
              </DropdownMenuItem>
            ) : null}

            <DropdownMenuItem
              disabled={!activeUrl}
              onClick={() => void handleCopyUrl()}
            >
              {copiedUrl ? (
                <Check className="mr-2 size-3.5" strokeWidth={1.6} />
              ) : (
                <Copy className="mr-2 size-3.5" strokeWidth={1.5} />
              )}
              Copy address
            </DropdownMenuItem>

            {activeUrl ? (
              <DropdownMenuItem
                onClick={() =>
                  window.open(activeUrl, "_blank", "noopener,noreferrer")
                }
              >
                <ExternalLink className="mr-2 size-3.5" strokeWidth={1.5} />
                Open in new tab
              </DropdownMenuItem>
            ) : null}

            {canRun ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onClick={() => void devServer.handlePrimaryAction()}
                >
                  {isDevRunning || isDevStarting ? (
                    <>
                      <Square className="mr-2 size-3.5" strokeWidth={1.5} />
                      Stop dev server
                    </>
                  ) : (
                    <>
                      <Play className="mr-2 size-3.5" strokeWidth={1.5} />
                      Start dev server
                    </>
                  )}
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Main Browser Viewport */}
      {engine === "agent" ? (
        <AgentBrowserView
          ref={agentRef}
          sessionId={sessionId}
          initialUrl={activeUrl}
          devServerUrl={devServerUrl}
          showDevtools={showDevtools}
          onUrlChange={(nextUrl) => {
            if (nextUrl) setAgentUrl(nextUrl);
          }}
          onBusyChange={setAgentBusy}
          onSendToChat={onMentionInChat}
        />
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col bg-muted/15">
          {previewCurrentUrl && !isLocalPreviewUrl(previewCurrentUrl) ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
              <span>
                External sites may block iframe embedding. Switch to Agent
                Browser for full Chrome rendering.
              </span>
              <button
                type="button"
                onClick={() => setEngine("agent")}
                className="rounded-md border border-border bg-background px-2 py-0.5 text-xs font-medium text-foreground hover:bg-muted"
              >
                Open in Agent Browser
              </button>
            </div>
          ) : null}

          <div className="flex min-h-0 flex-1 items-stretch justify-center overflow-auto">
            {iframeSrc ? (
              /* oxlint-disable react/iframe-missing-sandbox */
              <iframe
                ref={iframeRef}
                key={iframeSrc}
                src={iframeSrc}
                title="Workspace preview"
                className="h-full w-full border-0 bg-white transition-[max-width] duration-200"
                style={{ maxWidth: DEVICE_MAX_WIDTH[device] }}
                sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
              />
            ) : (
              /* oxlint-enable react/iframe-missing-sandbox */
              <div className="flex flex-col items-center justify-center gap-3 p-6 text-center">
                <p className="text-sm font-medium text-foreground">
                  {isDevStarting
                    ? "Starting workspace dev server…"
                    : "No preview server running"}
                </p>
                {canRun && !isDevStarting ? (
                  <button
                    type="button"
                    onClick={() => void devServer.handlePrimaryAction()}
                    className="rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
                  >
                    Start dev server
                  </button>
                ) : null}
              </div>
            )}
          </div>

          {showDevtools ? (
            <PreviewDevtools
              events={inspector.events}
              onClear={inspector.handleClear}
              onFix={(text) => {
                if (!onMentionInChat) return;
                onMentionInChat(
                  formatErrorForChat(text, previewCurrentUrl ?? ""),
                );
              }}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}
