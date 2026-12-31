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
  Tablet,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { safeExternalPreviewUrl } from "@/lib/preview/browser-view-state";
import type { DevServerControls } from "../hooks/use-dev-server";
import {
  type AgentBrowserHandle,
  AgentBrowserView,
} from "./agent-browser-view";
import { normalizeBrowserAddress } from "./sable-rail-helpers";

type DevicePreset = "desktop" | "tablet" | "mobile";

const DEVICE_OPTIONS: {
  id: DevicePreset;
  label: string;
  icon: typeof Monitor;
}[] = [
  { id: "desktop", label: "Desktop (1280×800)", icon: Monitor },
  { id: "tablet", label: "Tablet (768×1024)", icon: Tablet },
  { id: "mobile", label: "Mobile (390×844)", icon: Smartphone },
];

type WorkspacePreviewTabProps = {
  devServer: DevServerControls;
  sessionId: string;
  messages?: UIMessage[];
  previewDeploymentTargetUrl?: string | null;
  isDeploymentStale?: boolean;
  isDeploymentFailed?: boolean;
  canRun?: boolean;
  isActive: boolean;
  hideAddressBarOnMobile?: boolean;
  onMentionInChat?: (mention: string) => void;
};

/**
 * Calm, minimal workspace browser powered purely by `agent-browser` for
 * previewing sites and watching the agent browse.
 */
export function WorkspacePreviewTab({
  devServer,
  sessionId,
  messages: _messages = [],
  previewDeploymentTargetUrl,
  canRun = true,
  isActive,
  hideAddressBarOnMobile = false,
}: WorkspacePreviewTabProps) {
  const [currentUrl, setCurrentUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [draftUrl, setDraftUrl] = useState("");
  const [editingAddress, setEditingAddress] = useState(false);
  const [device, setDevice] = useState<DevicePreset>("desktop");
  const [pageVisible, setPageVisible] = useState(true);
  useEffect(() => {
    if (window.innerWidth < 768) setDevice("mobile");
    const sync = () => setPageVisible(!document.hidden);
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, []);

  const browserRef = useRef<AgentBrowserHandle | null>(null);
  const autoStartedRef = useRef(false);

  const devServerUrl =
    devServer.state.status === "ready" ? devServer.state.info.url : null;
  const initialUrl = devServerUrl ?? previewDeploymentTargetUrl ?? null;

  // Auto-start workspace dev server silently once when idle so local apps open
  // inside the workspace browser without popping open another tab.
  useEffect(() => {
    // A server that was already ready satisfies this workspace's initial
    // launch. A later idle/error transition is not a new first launch.
    if (devServer.state.status === "ready") {
      autoStartedRef.current = true;
      return;
    }
    if (
      autoStartedRef.current ||
      !isActive ||
      !pageVisible ||
      document.hidden ||
      !canRun ||
      !!previewDeploymentTargetUrl ||
      devServer.state.status !== "idle"
    ) {
      return;
    }
    autoStartedRef.current = true;
    void devServer.handlePrimaryAction({ openInNewTab: false });
  }, [isActive, canRun, pageVisible, devServer, previewDeploymentTargetUrl]);

  // The confirmed frame owns the address. Agent tool inputs and deployment
  // targets alone do not prove navigation success.
  const lastOpenedDeployUrlRef = useRef(previewDeploymentTargetUrl);
  useEffect(() => {
    if (
      !isActive ||
      !canRun ||
      !pageVisible ||
      document.hidden ||
      !previewDeploymentTargetUrl ||
      previewDeploymentTargetUrl === lastOpenedDeployUrlRef.current
    )
      return;
    lastOpenedDeployUrlRef.current = previewDeploymentTargetUrl;
    browserRef.current?.openUrl(previewDeploymentTargetUrl);
  }, [isActive, canRun, pageVisible, previewDeploymentTargetUrl]);

  const lastDevServerUrlRef = useRef(devServerUrl);
  useEffect(() => {
    if (devServerUrl) lastDevServerUrlRef.current = devServerUrl;
  }, [devServerUrl]);
  const isKnownLocalOffline =
    !devServerUrl &&
    !!lastDevServerUrlRef.current &&
    (() => {
      try {
        return (
          !!currentUrl &&
          new URL(currentUrl).origin ===
            new URL(lastDevServerUrlRef.current!).origin
        );
      } catch {
        return false;
      }
    })();
  const activeUrl = currentUrl ?? initialUrl;
  const externalPreviewUrl = safeExternalPreviewUrl(activeUrl);

  const devServerOrigin = (() => {
    if (!devServerUrl) return null;
    try {
      return new URL(devServerUrl).origin;
    } catch {
      return null;
    }
  })();

  // Show clean relative route (`/`, `/pricing`) when previewing the sandbox app
  // instead of the long internal Boxd hostname.
  const displayAddress = (() => {
    if (!activeUrl) return "";
    if (devServerOrigin) {
      try {
        const parsed = new URL(activeUrl);
        if (parsed.origin === devServerOrigin) {
          return `${parsed.pathname || "/"}${parsed.search}${parsed.hash}`;
        }
      } catch {
        // Fall through to raw URL
      }
    }
    return activeUrl;
  })();

  const handleSubmitAddress = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = draftUrl.trim();
    let normalized: string | null = null;
    if (raw.startsWith("/") && devServerOrigin) {
      normalized = `${devServerOrigin}${raw}`;
    } else if (!raw && devServerOrigin) {
      normalized = `${devServerOrigin}/`;
    } else {
      normalized = normalizeBrowserAddress(raw);
    }
    if (!normalized) {
      toast.error("Enter a valid route or URL");
      return;
    }
    setEditingAddress(false);
    browserRef.current?.openUrl(normalized);
  };

  const handleSelectDevice = (preset: DevicePreset) => {
    setDevice(preset);
    browserRef.current?.setDevice(preset);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Minimal browser bar: nav + route/address + desktop-only resolution switcher + external link */}
      <div
        className={`h-10 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2 ${
          hideAddressBarOnMobile ? "hidden sm:flex" : "flex"
        }`}
      >
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => browserRef.current?.nav("back")}
            disabled={!canRun}
            aria-label="Back"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground disabled:opacity-40 disabled:cursor-default"
          >
            <ArrowLeft className="size-3.5" strokeWidth={1.6} />
          </button>
          <button
            type="button"
            onClick={() => browserRef.current?.nav("forward")}
            disabled={!canRun}
            aria-label="Forward"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground disabled:opacity-40 disabled:cursor-default"
          >
            <ArrowRight className="size-3.5" strokeWidth={1.6} />
          </button>
          <button
            type="button"
            onClick={() => browserRef.current?.nav("reload")}
            disabled={!canRun}
            aria-label="Reload"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground disabled:opacity-40 disabled:cursor-default"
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
          className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-border/70 bg-muted/25 px-2.5 focus-within:border-foreground/30 focus-within:bg-background"
        >
          {activeUrl?.startsWith("https://") &&
          !displayAddress.startsWith("/") ? (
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
            value={editingAddress ? draftUrl : displayAddress}
            placeholder={devServerOrigin ? "/" : "Enter URL"}
            disabled={!canRun}
            aria-label="Browser route or address"
            onFocus={() => {
              setDraftUrl(displayAddress);
              setEditingAddress(true);
            }}
            onBlur={() => setEditingAddress(false)}
            onChange={(e) => setDraftUrl(e.target.value)}
            className="min-w-0 flex-1 bg-transparent font-mono text-base text-foreground placeholder:text-muted-foreground focus:outline-none sm:text-xs"
          />
        </form>

        <div
          className="hidden shrink-0 items-center rounded-md border border-border/70 bg-muted/25 p-0.5 md:flex"
          role="group"
          aria-label="Device resolution"
        >
          {DEVICE_OPTIONS.map(({ id, label, icon: Icon }) => {
            const active = device === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => handleSelectDevice(id)}
                disabled={!canRun}
                aria-label={label}
                aria-pressed={active}
                title={label}
                className={`inline-flex size-6 items-center justify-center rounded-sm transition-colors duration-150 disabled:opacity-40 disabled:cursor-default ${
                  active
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Icon className="size-3.5" strokeWidth={1.6} />
              </button>
            );
          })}
        </div>

        {externalPreviewUrl && !isKnownLocalOffline ? (
          <button
            type="button"
            onClick={() =>
              window.open(externalPreviewUrl, "_blank", "noopener,noreferrer")
            }
            aria-label="Open in new tab"
            title="Open in new tab"
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground"
          >
            <ExternalLink className="size-3.5" strokeWidth={1.6} />
          </button>
        ) : null}
      </div>

      {isKnownLocalOffline ? (
        <div
          data-local-preview-status
          className="flex min-h-9 shrink-0 items-center justify-between gap-2 border-b border-border px-2 py-1 text-xs text-muted-foreground"
        >
          <span role="status" className="min-w-0">
            {devServer.state.status === "starting"
              ? "Starting preview…"
              : devServer.state.status === "stopping"
                ? "Stopping preview…"
                : "Local preview unavailable"}
          </span>
          {canRun && (
            <button
              type="button"
              aria-label="Retry local preview"
              disabled={
                !isActive ||
                !pageVisible ||
                devServer.state.status === "starting" ||
                devServer.state.status === "stopping"
              }
              onClick={() => {
                if (
                  isActive &&
                  pageVisible &&
                  !document.hidden &&
                  (devServer.state.status === "idle" ||
                    devServer.state.status === "error")
                )
                  void devServer.handlePrimaryAction({ openInNewTab: false });
              }}
              className="inline-flex h-7 shrink-0 items-center rounded-md px-2 font-medium text-foreground hover:bg-muted/60 disabled:opacity-50"
            >
              Retry
            </button>
          )}
        </div>
      ) : null}
      <AgentBrowserView
        key={sessionId}
        ref={browserRef}
        sessionId={sessionId}
        isActive={isActive}
        canRun={canRun}
        initialUrl={initialUrl}
        devServerUrl={devServerUrl}
        devicePreset={device}
        showConsole={false}
        onUrlChange={(nextUrl) => {
          setCurrentUrl(nextUrl);
        }}
        onBusyChange={setBusy}
      />
    </div>
  );
}
