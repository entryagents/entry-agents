"use client";

import type { UIMessage } from "ai";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  CloudUpload,
  Copy,
  ExternalLink,
  History,
  Loader2,
  Terminal,
  Wrench,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type {
  VercelDeployGetResponse,
  VercelDeployPostResponse,
} from "@/app/api/sessions/[sessionId]/vercel-deploy/route";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { authClient } from "@/lib/auth/client";
import {
  sanitizeVercelProjectName,
  type VercelBuildLogLine,
  type VercelDeploymentSummary,
  type VercelReadyState,
  type VercelTeamSummary,
} from "@/lib/vercel/deploy-utils";
import { WorkspaceDeployStage } from "./workspace-deploy-stage";

type Props = {
  sessionId: string;
  hasSandbox: boolean;
  messages?: UIMessage[];
  onOpenPreviewUrl?: (url: string) => void;
  onAskAgentToFix?: (prompt: string) => void;
};

const POLL_INTERVAL_MS = 3000;

function isTerminalState(state: VercelReadyState): boolean {
  return state === "READY" || state === "ERROR" || state === "CANCELED";
}

function statusLabel(state: VercelReadyState): string {
  switch (state) {
    case "QUEUED":
      return "Queued";
    case "INITIALIZING":
      return "Initializing";
    case "BUILDING":
      return "Building";
    case "READY":
      return "Live";
    case "ERROR":
      return "Failed";
    case "CANCELED":
      return "Canceled";
  }
}

function statusBadgeTone(state: VercelReadyState): string {
  switch (state) {
    case "READY":
      return "text-foreground";
    case "ERROR":
      return "text-destructive";
    case "CANCELED":
      return "text-muted-foreground";
    default:
      return "text-amber-600 dark:text-amber-400";
  }
}

function formatRelativeTime(createdAt: number, nowMs: number): string {
  const sec = Math.max(1, Math.floor((nowMs - createdAt) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function formatElapsed(startMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return min > 0 ? `${min}m ${String(rem).padStart(2, "0")}s` : `${rem}s`;
}

/**
 * Architectural Vercel deployment panel for the workspace:
 * - Full-width 16:9 release stage (target preview, live 4-step build console,
 *   error console, or captured live screenshot)
 * - Inline editable project URL + Production/Preview toggle
 * - Hydrated deployment history across reloads + collapsible build logs
 * - Clear action footer (Visit site / Fix build with agent + Deploy / Redeploy)
 */
export function WorkspaceDeployDialog({
  sessionId,
  hasSandbox,
  messages = [],
  onOpenPreviewUrl,
  onAskAgentToFix,
}: Props) {
  const [open, setOpen] = useState(false);
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [connected, setConnected] = useState<boolean | null>(null);
  const [projectName, setProjectName] = useState("");
  const [linkedTeamId, setLinkedTeamId] = useState<string | null>(null);
  const [teams, setTeams] = useState<VercelTeamSummary[]>([]);
  const [reconnecting, setReconnecting] = useState(false);
  const [target, setTarget] = useState<"production" | "preview">("production");

  const [deploying, setDeploying] = useState(false);
  const [deployStartedAt, setDeployStartedAt] = useState<number | null>(null);
  const [deployment, setDeployment] = useState<VercelDeploymentSummary | null>(
    null,
  );
  const [recentDeployments, setRecentDeployments] = useState<
    VercelDeploymentSummary[]
  >([]);
  const [logs, setLogs] = useState<VercelBuildLogLine[]>([]);
  const [showLogs, setShowLogs] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [previewImage, setPreviewImage] = useState<string | null>(null);
  const [previewMimeType, setPreviewMimeType] = useState<
    "image/jpeg" | "image/png"
  >("image/jpeg");
  const [capturingPreview, setCapturingPreview] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const capturedForIdRef = useRef<string | null>(null);
  const lastSyncedAgentDeployUrlRef = useRef<string | null>(null);

  // Sync deployments triggered by the agent (`vercel_cli` / `vercel_api`)
  // straight into the deployment panel in real time.
  useEffect(() => {
    let latestUrl: string | null = null;
    for (const msg of messages) {
      if (msg.role !== "assistant" || !Array.isArray(msg.parts)) continue;
      for (const part of msg.parts) {
        const typeStr = String(part.type);
        if (typeStr !== "tool-vercel_cli" && typeStr !== "tool-vercel_api") {
          continue;
        }
        const serialized = JSON.stringify(part);
        const matches = serialized.match(
          /https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.vercel\.app/gi,
        );
        if (matches && matches.length > 0) {
          latestUrl = matches[matches.length - 1] ?? null;
        }
      }
    }
    if (!latestUrl || latestUrl === lastSyncedAgentDeployUrlRef.current) {
      return;
    }
    lastSyncedAgentDeployUrlRef.current = latestUrl;
    const host = latestUrl.replace(/^https?:\/\//, "");
    const derivedName = host.split(".")[0] || "entry-app";
    setDeployment((prev) => {
      if (prev?.url === latestUrl) return prev;
      return {
        id: `agent-${host}`,
        name: derivedName,
        url: latestUrl,
        inspectorUrl: null,
        readyState: "READY",
        readySubstate: "PROMOTED",
        target: "production",
        createdAt: Date.now(),
        errorMessage: null,
      };
    });
  }, [messages]);

  const loadConfig = useCallback(async () => {
    setLoadingConfig(true);
    setError(null);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/vercel-deploy`, {
        cache: "no-store",
      });
      const data = (await res.json()) as VercelDeployGetResponse;
      setConnected(Boolean(data.connected));
      setLinkedTeamId(data.linkedTeamId ?? null);
      setTeams(data.teams ?? []);
      setProjectName(
        (prev) => prev || data.suggestedProjectName || "entry-app",
      );
      if (data.recentDeployments && data.recentDeployments.length > 0) {
        setRecentDeployments(data.recentDeployments);
        setDeployment((prev) => prev ?? data.recentDeployments?.[0] ?? null);
      }
    } catch {
      setError("Could not load Vercel connection status");
    } finally {
      setLoadingConfig(false);
    }
  }, [sessionId]);

  useEffect(() => {
    if (open && connected === null) {
      void loadConfig();
    }
  }, [open, connected, loadConfig]);

  useEffect(() => {
    if (!deployment && !deploying) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [deployment, deploying]);

  const pollStatus = useCallback(
    async (deploymentId: string, capturePreview: boolean) => {
      if (deploymentId.startsWith("agent-")) return;
      if (capturePreview) setCapturingPreview(true);
      try {
        const qs = new URLSearchParams({
          deploymentId,
          logs: "1",
          ...(linkedTeamId ? { teamId: linkedTeamId } : {}),
          ...(capturePreview ? { capturePreview: "1" } : {}),
        });
        const res = await fetch(
          `/api/sessions/${sessionId}/vercel-deploy?${qs.toString()}`,
          { cache: "no-store" },
        );
        const data = (await res.json()) as VercelDeployGetResponse;
        if (data.deployment) {
          setDeployment(data.deployment);
          setRecentDeployments((prev) => {
            const exists = prev.some((d) => d.id === data.deployment!.id);
            if (!exists) return [data.deployment!, ...prev].slice(0, 4);
            return prev.map((d) =>
              d.id === data.deployment!.id ? data.deployment! : d,
            );
          });
        }
        if (data.logs) setLogs(data.logs);
        if (data.previewImage) {
          setPreviewImage(data.previewImage);
          setPreviewMimeType(data.previewMimeType ?? "image/jpeg");
        }
        if (data.error) setError(data.error);
      } catch {
        // Keep polling on transient network hiccups
      } finally {
        if (capturePreview) setCapturingPreview(false);
      }
    },
    [linkedTeamId, sessionId],
  );

  useEffect(() => {
    if (!deployment || isTerminalState(deployment.readyState)) return;
    const id = window.setInterval(() => {
      void pollStatus(deployment.id, false);
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [deployment, pollStatus]);

  useEffect(() => {
    if (
      !open ||
      !deployment ||
      deployment.readyState !== "READY" ||
      !deployment.url ||
      deployment.id.startsWith("agent-") ||
      capturedForIdRef.current === deployment.id
    ) {
      return;
    }
    capturedForIdRef.current = deployment.id;
    void pollStatus(deployment.id, true);
  }, [open, deployment, pollStatus]);

  const handleReconnectVercel = async () => {
    setReconnecting(true);
    try {
      const callbackURL =
        typeof window !== "undefined"
          ? window.location.pathname + window.location.search
          : "/settings/accounts";
      const result = await authClient.linkSocial({
        provider: "vercel",
        callbackURL,
        errorCallbackURL: callbackURL,
      });
      if (result?.error) {
        toast.error(result.error.message || "Could not reconnect Vercel");
      }
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not reconnect Vercel",
      );
    } finally {
      setReconnecting(false);
    }
  };

  const handleDeploy = async () => {
    const slug = sanitizeVercelProjectName(projectName);
    setProjectName(slug);
    setDeploying(true);
    setDeployStartedAt(Date.now());
    setNowMs(Date.now());
    setError(null);
    setPreviewImage(null);
    setLogs([]);
    capturedForIdRef.current = null;
    try {
      const res = await fetch(`/api/sessions/${sessionId}/vercel-deploy`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectName: slug,
          target,
          teamId: linkedTeamId,
        }),
      });
      const data = (await res.json()) as VercelDeployPostResponse;
      if (!res.ok || !data.ok || !data.deployment) {
        const msg = data.error || "Could not start Vercel deployment";
        setError(msg);
        toast.error(msg);
        return;
      }
      setNowMs(Date.now());
      setDeployment(data.deployment);
      setRecentDeployments((prev) =>
        [
          data.deployment!,
          ...prev.filter((d) => d.id !== data.deployment!.id),
        ].slice(0, 4),
      );
    } catch {
      setError("Could not reach deployment service");
      toast.error("Could not reach deployment service");
    } finally {
      setDeploying(false);
    }
  };

  const displayHost = deployment?.url
    ? deployment.url.replace(/^https?:\/\//, "")
    : `${sanitizeVercelProjectName(projectName || "entry-app")}.vercel.app`;

  const handleCopyUrl = () => {
    const targetUrl = deployment?.url ?? `https://${displayHost}`;
    void navigator.clipboard?.writeText(targetUrl);
    setCopied(true);
    toast.success("Deployment URL copied");
    window.setTimeout(() => setCopied(false), 1800);
  };

  const handleAskAgentToFix = () => {
    if (!onAskAgentToFix || !deployment) return;
    const tail = logs
      .slice(-16)
      .map((l) => l.text)
      .join("\n");
    const summary = deployment.errorMessage
      ? `${deployment.errorMessage}\n\n${tail}`
      : tail;
    onAskAgentToFix(
      `The Vercel deployment for "${deployment.name}" failed. Fix the build error below and verify locally:\n\n\`\`\`\n${summary.slice(0, 1800) || "Build failed on Vercel"}\n\`\`\``,
    );
    setOpen(false);
  };

  const isPublishing =
    deploying ||
    (deployment !== null && !isTerminalState(deployment.readyState));

  const elapsedLabel = formatElapsed(
    deployStartedAt ?? deployment?.createdAt ?? nowMs,
    nowMs,
  );

  const isAuthOrScopeError =
    error !== null &&
    /scope|re-authenticate|not authorized|expired|reconnect/i.test(error);

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className="rail-btn relative shrink-0"
            onClick={() => setOpen(true)}
            aria-label="Deploy to Vercel"
          >
            {isPublishing ? (
              <Loader2 size={15} className="animate-spin" aria-hidden="true" />
            ) : (
              <CloudUpload size={15} strokeWidth={1.6} aria-hidden="true" />
            )}
            {deployment?.readyState === "ERROR" && !isPublishing ? (
              <span
                className="absolute top-1 right-1 size-1.5 rounded-full bg-destructive"
                aria-hidden="true"
              />
            ) : null}
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">Deploy to Vercel</TooltipContent>
      </Tooltip>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="w-[calc(100vw-24px)] max-w-[calc(100vw-24px)] max-h-[88dvh] min-w-0 overflow-x-hidden overflow-y-auto rounded-2xl border border-border/80 bg-background p-4 shadow-xl sm:max-w-[540px] sm:p-5">
          {/* Clean header with unobstructed close button */}
          <div className="min-w-0 space-y-0.5 pr-8">
            <DialogTitle className="text-sm font-medium text-foreground">
              Deploy to Vercel
            </DialogTitle>
            {deployment ? (
              <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                <span className={statusBadgeTone(deployment.readyState)}>
                  {statusLabel(deployment.readyState)}
                </span>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">
                  {formatRelativeTime(deployment.createdAt, nowMs)}
                </span>
                {deployment.inspectorUrl ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <a
                      href={deployment.inspectorUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-0.5 text-muted-foreground transition-colors hover:text-foreground"
                    >
                      <span>Inspect</span>
                      <ExternalLink className="size-3" strokeWidth={1.6} />
                    </a>
                  </>
                ) : null}
              </p>
            ) : null}
          </div>

          {loadingConfig && connected === null ? (
            <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              <span>Checking Vercel connection…</span>
            </div>
          ) : connected === false ? (
            <div className="min-w-0 space-y-4 pt-2">
              <p className="text-xs leading-relaxed text-muted-foreground">
                Connect your Vercel account in Settings to deploy this workspace
                directly to your own live URL.
              </p>
              <Link
                href="/settings/accounts"
                className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-medium text-background transition-opacity duration-150 hover:opacity-90"
              >
                <span>Connect Vercel in Settings</span>
                <ArrowUpRight className="size-3.5" strokeWidth={1.6} />
              </Link>
            </div>
          ) : (
            <div className="min-w-0 space-y-4">
              {/* Full-width 16:9 live preview / build console stage */}
              <WorkspaceDeployStage
                deployment={deployment}
                deploying={deploying}
                displayHost={displayHost}
                logs={logs}
                previewImage={previewImage}
                previewMimeType={previewMimeType}
                capturingPreview={capturingPreview}
                copied={copied}
                elapsedLabel={elapsedLabel}
                onCopyUrl={handleCopyUrl}
                onOpenPreviewUrl={
                  onOpenPreviewUrl
                    ? (url) => {
                        onOpenPreviewUrl(url);
                        setOpen(false);
                      }
                    : undefined
                }
                onRefreshPreview={() => {
                  if (deployment && !deployment.id.startsWith("agent-")) {
                    void pollStatus(deployment.id, true);
                  }
                }}
              />

              {error ? (
                <div className="min-w-0 space-y-2.5 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-xs text-destructive">
                  <p className="break-words leading-relaxed">{error}</p>
                  {isAuthOrScopeError ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={reconnecting}
                        onClick={() => void handleReconnectVercel()}
                        className="inline-flex h-7 items-center gap-1.5 rounded-md bg-destructive px-2.5 text-xs font-medium text-destructive-foreground transition-opacity hover:opacity-90 disabled:opacity-60"
                      >
                        {reconnecting ? (
                          <Loader2 className="size-3 animate-spin" />
                        ) : null}
                        <span>Reconnect Vercel and grant team access</span>
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* Environment & optional Team selector */}
              <div
                className={`grid min-w-0 gap-3 ${
                  teams.length > 0
                    ? "grid-cols-1 sm:grid-cols-2"
                    : "grid-cols-1"
                }`}
              >
                <div className="min-w-0 space-y-1.5">
                  <span className="block text-xs text-muted-foreground">
                    Environment
                  </span>
                  <div
                    className="grid grid-cols-2 rounded-lg border border-border/70 bg-muted/40 p-0.5 text-xs"
                    role="radiogroup"
                    aria-label="Deployment environment"
                  >
                    {(["production", "preview"] as const).map((env) => {
                      const active = target === env;
                      return (
                        <button
                          key={env}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          disabled={isPublishing}
                          onClick={() => setTarget(env)}
                          className={`h-7 rounded-md px-2 text-xs font-medium transition-colors ${
                            active
                              ? "bg-background text-foreground shadow-2xs"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {env === "production" ? "Production" : "Preview"}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {teams.length > 0 ? (
                  <div className="min-w-0 space-y-1.5">
                    <label
                      htmlFor="vercel-team-select"
                      className="block text-xs text-muted-foreground"
                    >
                      Vercel team
                    </label>
                    <select
                      id="vercel-team-select"
                      value={linkedTeamId ?? ""}
                      disabled={isPublishing}
                      onChange={(e) => setLinkedTeamId(e.target.value || null)}
                      className="h-8 w-full min-w-0 rounded-lg border border-border/80 bg-muted/20 px-2.5 text-xs text-foreground focus:border-foreground/40 focus:outline-none"
                    >
                      {teams.map((team) => (
                        <option key={team.id} value={team.id}>
                          {team.name}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : null}
              </div>

              {/* Inline editable project URL */}
              <div className="min-w-0 space-y-1.5">
                <label
                  htmlFor="vercel-project-slug"
                  className="block text-xs text-muted-foreground"
                >
                  Project domain
                </label>
                <div className="flex min-w-0 items-center gap-1 rounded-lg border border-border/80 bg-muted/20 px-2.5 py-1.5 focus-within:border-foreground/40">
                  <input
                    id="vercel-project-slug"
                    type="text"
                    value={projectName}
                    disabled={isPublishing}
                    onChange={(e) => setProjectName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !isPublishing && hasSandbox) {
                        e.preventDefault();
                        void handleDeploy();
                      }
                    }}
                    placeholder="entry-app"
                    className="min-w-0 flex-1 bg-transparent font-mono text-sm text-foreground focus:outline-none sm:text-xs"
                  />
                  <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                    .vercel.app
                  </span>
                  <button
                    type="button"
                    onClick={handleCopyUrl}
                    aria-label="Copy target URL"
                    className="ml-1 inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    {copied ? (
                      <Check className="size-3.5 text-foreground" />
                    ) : (
                      <Copy className="size-3.5" strokeWidth={1.6} />
                    )}
                  </button>
                </div>
              </div>

              {/* Quiet collapsible sections for Build logs & Recent deployments */}
              {deployment || recentDeployments.length > 0 ? (
                <div className="divide-y divide-border/60 rounded-xl border border-border/70 bg-card">
                  {deployment && !isPublishing ? (
                    <div>
                      <button
                        type="button"
                        onClick={() => {
                          const next = !showLogs;
                          setShowLogs(next);
                          if (
                            next &&
                            logs.length === 0 &&
                            !deployment.id.startsWith("agent-")
                          ) {
                            void pollStatus(deployment.id, false);
                          }
                        }}
                        className="flex h-10 w-full items-center justify-between gap-2 px-3.5 text-xs text-foreground transition-colors hover:bg-muted/40"
                      >
                        <span className="inline-flex items-center gap-2">
                          <Terminal
                            className="size-3.5 text-muted-foreground"
                            strokeWidth={1.6}
                          />
                          <span>Build logs</span>
                        </span>
                        {showLogs ? (
                          <ChevronUp
                            className="size-3.5 text-muted-foreground"
                            strokeWidth={1.6}
                          />
                        ) : (
                          <ChevronDown
                            className="size-3.5 text-muted-foreground"
                            strokeWidth={1.6}
                          />
                        )}
                      </button>
                      {showLogs ? (
                        <div className="max-h-40 overflow-y-auto border-t border-border/60 bg-muted/20 px-3.5 py-2.5 font-mono text-[11px] leading-relaxed text-foreground/90">
                          {logs.length > 0 ? (
                            logs.map((line) => (
                              <div
                                key={line.id}
                                className="whitespace-pre-wrap break-words"
                              >
                                {line.text}
                              </div>
                            ))
                          ) : (
                            <span className="font-sans text-xs text-muted-foreground">
                              No build log lines available
                            </span>
                          )}
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {recentDeployments.length > 0 ? (
                    <div>
                      <button
                        type="button"
                        onClick={() => setShowHistory((v) => !v)}
                        className="flex h-10 w-full items-center justify-between gap-2 px-3.5 text-xs text-foreground transition-colors hover:bg-muted/40"
                      >
                        <span className="inline-flex items-center gap-2">
                          <History
                            className="size-3.5 text-muted-foreground"
                            strokeWidth={1.6}
                          />
                          <span>Recent deployments</span>
                          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                            {recentDeployments.length}
                          </span>
                        </span>
                        {showHistory ? (
                          <ChevronUp
                            className="size-3.5 text-muted-foreground"
                            strokeWidth={1.6}
                          />
                        ) : (
                          <ChevronDown
                            className="size-3.5 text-muted-foreground"
                            strokeWidth={1.6}
                          />
                        )}
                      </button>
                      {showHistory ? (
                        <div className="divide-y divide-border/50 border-t border-border/60">
                          {recentDeployments.map((item) => {
                            const selected = item.id === deployment?.id;
                            const host =
                              item.url?.replace(/^https?:\/\//, "") ??
                              item.name;
                            return (
                              <div
                                key={item.id}
                                className={`flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs ${
                                  selected ? "bg-muted/30" : ""
                                }`}
                              >
                                <button
                                  type="button"
                                  onClick={() => {
                                    setDeployment(item);
                                    setPreviewImage(null);
                                    capturedForIdRef.current = null;
                                  }}
                                  className="min-w-0 flex-1 text-left"
                                >
                                  <p className="truncate font-mono text-[11px] text-foreground">
                                    {host}
                                  </p>
                                  <p className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                                    <span
                                      className={statusBadgeTone(
                                        item.readyState,
                                      )}
                                    >
                                      {statusLabel(item.readyState)}
                                    </span>
                                    <span aria-hidden="true">·</span>
                                    <span>
                                      {item.target === "production"
                                        ? "Production"
                                        : "Preview"}
                                    </span>
                                    <span aria-hidden="true">·</span>
                                    <span className="tabular-nums">
                                      {formatRelativeTime(
                                        item.createdAt,
                                        nowMs,
                                      )}
                                    </span>
                                  </p>
                                </button>
                                {item.url ? (
                                  <a
                                    href={item.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    aria-label={`Open ${host}`}
                                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                                  >
                                    <ArrowUpRight
                                      className="size-3.5"
                                      strokeWidth={1.6}
                                    />
                                  </a>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* Action footer */}
              <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:items-center sm:justify-end">
                {deployment?.readyState === "ERROR" && onAskAgentToFix ? (
                  <button
                    type="button"
                    onClick={handleAskAgentToFix}
                    className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 text-xs font-medium text-destructive transition-colors hover:bg-destructive/15"
                  >
                    <Wrench className="size-3.5" strokeWidth={1.6} />
                    <span>Fix build with agent</span>
                  </button>
                ) : deployment?.url ? (
                  <a
                    href={deployment.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-border bg-background px-3.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                  >
                    <span>Visit site</span>
                    <ArrowUpRight className="size-3.5" strokeWidth={1.6} />
                  </a>
                ) : null}

                <button
                  type="button"
                  onClick={() => void handleDeploy()}
                  disabled={isPublishing || !hasSandbox}
                  className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg bg-foreground px-4 text-xs font-medium text-background transition-opacity duration-150 hover:opacity-90 disabled:opacity-50"
                >
                  {isPublishing ? (
                    <>
                      <Loader2 className="size-3.5 animate-spin" />
                      <span>Deploying</span>
                    </>
                  ) : (
                    <span>
                      {deployment?.readyState === "ERROR"
                        ? "Retry deploy"
                        : deployment
                          ? "Redeploy"
                          : "Deploy"}
                    </span>
                  )}
                </button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
