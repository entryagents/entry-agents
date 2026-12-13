"use client";

import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  CloudUpload,
  Copy,
  Globe,
  Loader2,
  Lock,
  RotateCw,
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
import {
  sanitizeVercelProjectName,
  type VercelBuildLogLine,
  type VercelDeploymentSummary,
  type VercelReadyState,
} from "@/lib/vercel/deploy-utils";

type Props = {
  sessionId: string;
  hasSandbox: boolean;
  onOpenPreviewUrl?: (url: string) => void;
  onAskAgentToFix?: (prompt: string) => void;
};

const POLL_INTERVAL_MS = 3000;

function isTerminalState(state: VercelReadyState): boolean {
  return state === "READY" || state === "ERROR" || state === "CANCELED";
}

function stageIndex(state: VercelReadyState, uploading: boolean): 0 | 1 | 2 {
  if (uploading || state === "QUEUED") return 0;
  if (state === "INITIALIZING" || state === "BUILDING") return 1;
  return 2;
}

function statusLabel(state: VercelReadyState): string {
  switch (state) {
    case "QUEUED":
      return "Queued";
    case "INITIALIZING":
      return "Preparing build";
    case "BUILDING":
      return "Building";
    case "READY":
      return "Live";
    case "ERROR":
      return "Build failed";
    case "CANCELED":
      return "Canceled";
  }
}

function statusDotClass(state: VercelReadyState): string {
  switch (state) {
    case "READY":
      return "bg-emerald-500";
    case "ERROR":
      return "bg-red-500";
    case "CANCELED":
      return "bg-muted-foreground/60";
    default:
      return "bg-amber-500";
  }
}

function formatElapsed(createdAt: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - createdAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s`;
}

function VercelMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 76 65"
      fill="currentColor"
      aria-hidden="true"
      className={className}
    >
      <path d="M37.5274 0L75.0548 65H0L37.5274 0Z" />
    </svg>
  );
}

const PIPELINE_STEPS = ["Upload", "Build", "Live"] as const;

/**
 * Architectural Vercel Launchpad dialog:
 * - Inline-editable live domain bar inside a 16:10 browser stage
 * - 3-step live pipeline (Upload -> Build -> Live) with tabular-nums timer
 * - Full-bleed live screenshot preview once READY, with one-tap workspace open
 * - Instant "Fix with agent" handoff + expandable monospace build logs on error
 */
export function WorkspaceDeployDialog({
  sessionId,
  hasSandbox,
  onOpenPreviewUrl,
  onAskAgentToFix,
}: Props) {
  const [open, setOpen] = useState(false);
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [connected, setConnected] = useState<boolean | null>(null);
  const [projectName, setProjectName] = useState("");
  const [linkedTeamId, setLinkedTeamId] = useState<string | null>(null);
  const [target, setTarget] = useState<"production" | "preview">("production");

  const [deploying, setDeploying] = useState(false);
  const [deployment, setDeployment] = useState<VercelDeploymentSummary | null>(
    null,
  );
  const [logs, setLogs] = useState<VercelBuildLogLine[]>([]);
  const [showLogs, setShowLogs] = useState(false);
  const [previewImage, setPreviewImage] = useState<string | null>(null);
  const [previewMimeType, setPreviewMimeType] = useState<
    "image/jpeg" | "image/png"
  >("image/jpeg");
  const [capturingPreview, setCapturingPreview] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const capturedForIdRef = useRef<string | null>(null);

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
      setProjectName(
        (prev) => prev || data.suggestedProjectName || "entry-app",
      );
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
    if (!deployment || isTerminalState(deployment.readyState)) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [deployment]);

  const pollStatus = useCallback(
    async (deploymentId: string, capturePreview: boolean) => {
      try {
        const qs = new URLSearchParams({
          deploymentId,
          logs: "1",
          ...(capturePreview ? { capturePreview: "1" } : {}),
        });
        const res = await fetch(
          `/api/sessions/${sessionId}/vercel-deploy?${qs.toString()}`,
          { cache: "no-store" },
        );
        const data = (await res.json()) as VercelDeployGetResponse;
        if (data.deployment) setDeployment(data.deployment);
        if (data.logs) setLogs(data.logs);
        if (data.previewImage) {
          setPreviewImage(data.previewImage);
          setPreviewMimeType(data.previewMimeType ?? "image/jpeg");
        }
        if (data.error) setError(data.error);
      } catch {
        // Keep polling on transient network hiccups
      }
    },
    [sessionId],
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
      !deployment ||
      deployment.readyState !== "READY" ||
      !deployment.url ||
      capturedForIdRef.current === deployment.id
    ) {
      return;
    }
    capturedForIdRef.current = deployment.id;
    setCapturingPreview(true);
    void pollStatus(deployment.id, true).finally(() => {
      setCapturingPreview(false);
    });
  }, [deployment, pollStatus]);

  const handleDeploy = async () => {
    const slug = sanitizeVercelProjectName(projectName);
    setProjectName(slug);
    setDeploying(true);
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
    } catch {
      setError("Could not reach deployment service");
      toast.error("Could not reach deployment service");
    } finally {
      setDeploying(false);
    }
  };

  const handleCopyUrl = () => {
    const targetUrl =
      deployment?.url ??
      `https://${sanitizeVercelProjectName(projectName)}.vercel.app`;
    void navigator.clipboard?.writeText(targetUrl);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const handleAskAgentToFix = () => {
    if (!onAskAgentToFix || !deployment) return;
    const tail = logs
      .slice(-12)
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

  const latestLogLine = logs.at(-1)?.text ?? null;
  const activeStep = deployment
    ? stageIndex(deployment.readyState, deploying)
    : deploying
      ? 0
      : -1;
  const displayHost = deployment?.url
    ? deployment.url.replace(/^https?:\/\//, "")
    : `${sanitizeVercelProjectName(projectName || "entry-app")}.vercel.app`;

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
            <CloudUpload size={15} strokeWidth={1.6} aria-hidden="true" />
            {deployment ? (
              <span
                className={`absolute top-1 right-1 size-1.5 rounded-full ${statusDotClass(deployment.readyState)}`}
                aria-hidden="true"
              />
            ) : null}
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">Deploy to Vercel</TooltipContent>
      </Tooltip>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="w-[calc(100vw-24px)] max-h-[88dvh] overflow-y-auto rounded-2xl border border-border/80 bg-background p-0 shadow-2xl sm:max-w-xl">
          {/* Blended top bar — no harsh divider line */}
          <div className="flex items-center justify-between gap-3 px-4 pt-4 pb-2 pr-11">
            <DialogTitle className="flex items-center gap-2 text-sm font-medium text-foreground">
              <span className="inline-flex size-6 items-center justify-center rounded-md bg-foreground text-background">
                <VercelMark className="size-3" />
              </span>
              <span>Deploy</span>
              {deployment ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-muted/35 px-2 py-0.5 text-[11px] font-medium text-foreground">
                  <span
                    className={`size-1.5 rounded-full ${statusDotClass(deployment.readyState)}`}
                    aria-hidden="true"
                  />
                  <span>{statusLabel(deployment.readyState)}</span>
                  {!isTerminalState(deployment.readyState) ? (
                    <span className="font-mono tabular-nums text-muted-foreground">
                      {formatElapsed(deployment.createdAt, nowMs)}
                    </span>
                  ) : null}
                </span>
              ) : null}
            </DialogTitle>

            {connected ? (
              <div
                className="inline-flex shrink-0 rounded-lg border border-border/70 bg-muted/30 p-0.5"
                role="group"
                aria-label="Deployment target"
              >
                {(["production", "preview"] as const).map((item) => {
                  const active = target === item;
                  return (
                    <button
                      key={item}
                      type="button"
                      onClick={() => setTarget(item)}
                      disabled={deploying}
                      className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors duration-150 ${
                        active
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {item === "production" ? "Production" : "Preview"}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>

          <div className="space-y-3 px-4 pb-4">
            {loadingConfig && connected === null ? (
              <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                <span>Checking Vercel connection…</span>
              </div>
            ) : connected === false ? (
              <div className="rounded-xl border border-border/80 bg-muted/20 p-5 text-center">
                <div className="mx-auto mb-3 flex size-10 items-center justify-center rounded-xl bg-foreground text-background">
                  <VercelMark className="size-4" />
                </div>
                <p className="text-sm font-medium text-foreground">
                  Connect your Vercel account
                </p>
                <p className="mx-auto mt-1 max-w-xs text-xs text-muted-foreground">
                  Publish this workspace directly to your own Vercel project
                  with live status and preview screenshots.
                </p>
                <Link
                  href="/settings"
                  className="mt-4 inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3.5 text-xs font-medium text-background transition-opacity duration-150 hover:opacity-90"
                >
                  <span>Connect in Settings</span>
                  <ArrowUpRight className="size-3.5" strokeWidth={1.6} />
                </Link>
              </div>
            ) : (
              <>
                {/* Hero Browser-Framed Stage */}
                <div className="overflow-hidden rounded-xl border border-border/80 bg-muted/15">
                  {/* Inline-editable domain chrome */}
                  <div className="flex items-center gap-2 border-b border-border/60 bg-muted/25 px-3 py-2">
                    <div
                      className="hidden items-center gap-1 sm:flex"
                      aria-hidden="true"
                    >
                      <span className="size-2 rounded-full bg-border" />
                      <span className="size-2 rounded-full bg-border" />
                      <span className="size-2 rounded-full bg-border" />
                    </div>

                    <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md border border-border/70 bg-background px-2.5 py-1">
                      <Lock
                        className="size-3 shrink-0 text-muted-foreground"
                        strokeWidth={1.6}
                      />
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                        https://
                      </span>
                      <input
                        type="text"
                        value={projectName}
                        onChange={(e) => setProjectName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !deploying && hasSandbox) {
                            e.preventDefault();
                            void handleDeploy();
                          }
                        }}
                        placeholder="my-app"
                        aria-label="Vercel project name"
                        disabled={deploying}
                        className="min-w-0 flex-1 bg-transparent font-mono text-base font-medium text-foreground placeholder:text-muted-foreground focus:outline-none sm:text-[11px]"
                      />
                      <span className="hidden shrink-0 font-mono text-[11px] text-muted-foreground sm:inline">
                        .vercel.app
                      </span>
                    </div>

                    {deployment?.url ? (
                      <div className="flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          onClick={handleCopyUrl}
                          aria-label="Copy deployment URL"
                          className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                        >
                          {copied ? (
                            <Check className="size-3.5 text-emerald-500" />
                          ) : (
                            <Copy className="size-3.5" strokeWidth={1.6} />
                          )}
                        </button>
                        <a
                          href={deployment.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label="Visit live deployment"
                          className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                        >
                          <ArrowUpRight
                            className="size-3.5"
                            strokeWidth={1.6}
                          />
                        </a>
                      </div>
                    ) : null}
                  </div>

                  {/* 16:10 Stage Canvas */}
                  <div className="relative aspect-[16/10] w-full bg-background">
                    {deployment?.readyState === "READY" ? (
                      previewImage ? (
                        <div className="group relative h-full w-full">
                          {/* oxlint-disable @next/next/no-img-element */}
                          <img
                            src={`data:${previewMimeType};base64,${previewImage}`}
                            alt={`Live preview of ${deployment.name}`}
                            className="h-full w-full object-cover object-top"
                          />
                          <div className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 bg-gradient-to-t from-background/95 via-background/70 to-transparent px-3 pt-8 pb-3">
                            <span className="truncate font-mono text-[11px] text-foreground">
                              {displayHost}
                            </span>
                            {deployment.url && onOpenPreviewUrl ? (
                              <button
                                type="button"
                                onClick={() => {
                                  if (deployment.url) {
                                    onOpenPreviewUrl(deployment.url);
                                    setOpen(false);
                                  }
                                }}
                                className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-foreground px-2.5 text-xs font-medium text-background transition-opacity duration-150 hover:opacity-90"
                              >
                                <Globe className="size-3" strokeWidth={1.6} />
                                <span>Open in browser</span>
                              </button>
                            ) : null}
                          </div>
                        </div>
                      ) : (
                        <div className="flex h-full flex-col items-center justify-center gap-2.5 p-6 text-center">
                          {capturingPreview ? (
                            <>
                              <Loader2 className="size-4 animate-spin text-muted-foreground" />
                              <p className="text-xs text-muted-foreground">
                                Capturing live preview…
                              </p>
                            </>
                          ) : (
                            <>
                              <span className="inline-flex size-9 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                                <Check className="size-4" strokeWidth={2} />
                              </span>
                              <div className="space-y-0.5">
                                <p className="text-sm font-medium text-foreground">
                                  Live on Vercel
                                </p>
                                <p className="font-mono text-xs text-muted-foreground">
                                  {displayHost}
                                </p>
                              </div>
                              {deployment.url && onOpenPreviewUrl ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (deployment.url) {
                                      onOpenPreviewUrl(deployment.url);
                                      setOpen(false);
                                    }
                                  }}
                                  className="mt-1 inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3.5 text-xs font-medium text-background transition-opacity duration-150 hover:opacity-90"
                                >
                                  <Globe
                                    className="size-3.5"
                                    strokeWidth={1.6}
                                  />
                                  <span>Open in browser</span>
                                </button>
                              ) : null}
                            </>
                          )}
                        </div>
                      )
                    ) : deployment?.readyState === "ERROR" ? (
                      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
                        <div className="space-y-1">
                          <p className="text-sm font-medium text-foreground">
                            Build failed on Vercel
                          </p>
                          <p className="mx-auto max-w-sm line-clamp-3 font-mono text-[11px] text-destructive">
                            {deployment.errorMessage ||
                              latestLogLine ||
                              "Inspect the build logs below for details."}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center justify-center gap-2">
                          {onAskAgentToFix ? (
                            <button
                              type="button"
                              onClick={handleAskAgentToFix}
                              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3.5 text-xs font-medium text-background transition-opacity duration-150 hover:opacity-90"
                            >
                              <Wrench className="size-3.5" strokeWidth={1.6} />
                              <span>Fix with agent</span>
                            </button>
                          ) : null}
                          <button
                            type="button"
                            onClick={() => setShowLogs(true)}
                            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                          >
                            <Terminal className="size-3.5" strokeWidth={1.6} />
                            <span>Inspect logs</span>
                          </button>
                        </div>
                      </div>
                    ) : deploying || deployment ? (
                      <div className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center">
                        {/* 3-Step Pipeline */}
                        <div className="flex w-full max-w-xs items-center justify-between gap-2">
                          {PIPELINE_STEPS.map((step, idx) => {
                            const done = activeStep > idx;
                            const current = activeStep === idx;
                            return (
                              <div
                                key={step}
                                className="flex flex-1 flex-col items-center gap-1.5"
                              >
                                <div className="flex w-full items-center">
                                  <div
                                    className={`h-px flex-1 ${
                                      idx === 0
                                        ? "bg-transparent"
                                        : done || current
                                          ? "bg-foreground/40"
                                          : "bg-border"
                                    }`}
                                  />
                                  <span
                                    className={`inline-flex size-5 shrink-0 items-center justify-center rounded-full border text-[10px] font-medium tabular-nums ${
                                      done
                                        ? "border-foreground bg-foreground text-background"
                                        : current
                                          ? "border-foreground bg-background text-foreground"
                                          : "border-border bg-background text-muted-foreground"
                                    }`}
                                  >
                                    {done ? (
                                      <Check
                                        className="size-3"
                                        strokeWidth={2}
                                      />
                                    ) : current ? (
                                      <Loader2 className="size-3 animate-spin" />
                                    ) : (
                                      idx + 1
                                    )}
                                  </span>
                                  <div
                                    className={`h-px flex-1 ${
                                      idx === PIPELINE_STEPS.length - 1
                                        ? "bg-transparent"
                                        : done
                                          ? "bg-foreground/40"
                                          : "bg-border"
                                    }`}
                                  />
                                </div>
                                <span
                                  className={`text-[11px] ${
                                    current || done
                                      ? "font-medium text-foreground"
                                      : "text-muted-foreground"
                                  }`}
                                >
                                  {step}
                                </span>
                              </div>
                            );
                          })}
                        </div>

                        <p className="max-w-sm truncate font-mono text-[11px] text-muted-foreground">
                          {deploying
                            ? "Uploading workspace files to Vercel…"
                            : latestLogLine ||
                              `${statusLabel(deployment!.readyState)}…`}
                        </p>
                      </div>
                    ) : (
                      /* Ready-to-ship architectural launch canvas */
                      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
                        <div className="space-y-1">
                          <p className="text-sm font-medium text-foreground">
                            Ready to ship
                          </p>
                          <p className="max-w-xs text-xs text-muted-foreground">
                            Edit the project slug above, then publish directly
                            from this workspace to your Vercel account.
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleDeploy()}
                          disabled={deploying || !hasSandbox}
                          className="inline-flex h-9 items-center gap-2 rounded-lg bg-foreground px-4 text-xs font-medium text-background transition-opacity duration-150 hover:opacity-90 disabled:opacity-50"
                        >
                          <VercelMark className="size-3" />
                          <span>Deploy to Vercel</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {error ? (
                  <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                    {error}
                  </div>
                ) : null}

                {/* Compact footer bar: Logs + Dashboard + Redeploy */}
                {deployment ? (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => setShowLogs((prev) => !prev)}
                          className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
                        >
                          <Terminal className="size-3.5" strokeWidth={1.6} />
                          <span>Build logs</span>
                          {showLogs ? (
                            <ChevronUp className="size-3.5" strokeWidth={1.6} />
                          ) : (
                            <ChevronDown
                              className="size-3.5"
                              strokeWidth={1.6}
                            />
                          )}
                        </button>

                        {deployment.inspectorUrl ? (
                          <a
                            href={deployment.inspectorUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
                          >
                            <span>Dashboard</span>
                            <ArrowUpRight
                              className="size-3"
                              strokeWidth={1.6}
                            />
                          </a>
                        ) : null}
                      </div>

                      <button
                        type="button"
                        onClick={() => void handleDeploy()}
                        disabled={deploying || !hasSandbox}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                      >
                        {deploying ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : (
                          <RotateCw className="size-3.5" strokeWidth={1.6} />
                        )}
                        <span>Redeploy</span>
                      </button>
                    </div>

                    {showLogs ? (
                      <div className="max-h-40 overflow-auto rounded-xl border border-border/70 bg-muted/20 p-3 font-mono text-[11px] leading-relaxed text-foreground/90">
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
                          <p className="font-sans text-xs text-muted-foreground">
                            Waiting for build output…
                          </p>
                        )}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
