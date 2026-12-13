"use client";

import type { UIMessage } from "ai";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CloudUpload,
  Copy,
  Globe,
  Loader2,
  Pencil,
  Scan,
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
      return "Ready";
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

function formatUpdatedAgo(createdAt: number, nowMs: number): string {
  const sec = Math.max(1, Math.floor((nowMs - createdAt) / 1000));
  if (sec < 60) return `Updated ${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `Updated ${min}m ago`;
  return `Updated ${Math.floor(min / 60)}h ago`;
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

/**
 * Clean, compact Production Deployment card inspired by Vercel/v0:
 * - Compact thumbnail on the left (shows live build logs while building,
 *   snaps to live screenshot once Ready) + domain/copy/status on the right
 * - Quiet menu rows (Customize domain, Target, Open in browser, Build logs, Inspect on Vercel)
 * - Clean 2-button footer (Visit Site + Publish Changes)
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
  const [editingDomain, setEditingDomain] = useState(false);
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
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const capturedForIdRef = useRef<string | null>(null);
  const lastSyncedAgentDeployUrlRef = useRef<string | null>(null);

  // Sync deployments triggered by the agent (`vercel_cli` / `vercel_api`)
  // straight into the Production Deployment UI in real time.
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
    if (!deployment) return;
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
    void pollStatus(deployment.id, true);
  }, [deployment, pollStatus]);

  const handleDeploy = async () => {
    const slug = sanitizeVercelProjectName(projectName);
    setProjectName(slug);
    setEditingDomain(false);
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

  const displayHost = deployment?.url
    ? deployment.url.replace(/^https?:\/\//, "")
    : `${sanitizeVercelProjectName(projectName || "entry-app")}.vercel.app`;

  const handleCopyUrl = () => {
    const targetUrl = deployment?.url ?? `https://${displayHost}`;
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

  const isPublishing =
    deploying ||
    (deployment !== null && !isTerminalState(deployment.readyState));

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
            {deployment && !isPublishing ? (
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
        <DialogContent className="w-[calc(100vw-24px)] max-h-[88dvh] overflow-y-auto rounded-2xl border border-border/80 bg-background p-4 shadow-xl sm:max-w-[390px]">
          <DialogTitle className="pr-8 text-[13px] font-medium text-foreground">
            {target === "production"
              ? "Production Deployment"
              : "Preview Deployment"}
          </DialogTitle>

          {loadingConfig && connected === null ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              <span>Checking Vercel…</span>
            </div>
          ) : connected === false ? (
            <div className="space-y-3 pt-1">
              <p className="text-xs text-muted-foreground">
                Connect your Vercel account in Settings to publish this
                workspace directly to your own live URL.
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
            <div className="space-y-3.5">
              {/* Compact v0-style thumbnail + metadata row */}
              <div className="flex items-start gap-3">
                <button
                  type="button"
                  disabled={!deployment?.url || !onOpenPreviewUrl}
                  onClick={() => {
                    if (deployment?.url && onOpenPreviewUrl) {
                      onOpenPreviewUrl(deployment.url);
                      setOpen(false);
                    }
                  }}
                  className="relative h-[74px] w-[112px] shrink-0 overflow-hidden rounded-lg border border-border/80 bg-muted/30 text-left disabled:cursor-default"
                  aria-label="Open deployment preview in browser"
                >
                  {deployment?.readyState === "READY" && previewImage ? (
                    /* oxlint-disable @next/next/no-img-element */
                    <img
                      src={`data:${previewMimeType};base64,${previewImage}`}
                      alt={`Preview of ${deployment.name}`}
                      className="h-full w-full object-cover object-top"
                    />
                  ) : isPublishing ? (
                    <div className="h-full w-full overflow-hidden p-1.5 font-mono text-[8px] leading-[1.35] text-muted-foreground">
                      {logs.length > 0 ? (
                        logs.slice(-5).map((line) => (
                          <div key={line.id} className="truncate">
                            {line.text}
                          </div>
                        ))
                      ) : (
                        <div>Uploading files…</div>
                      )}
                    </div>
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-muted-foreground/60">
                      <VercelMark className="size-4" />
                    </div>
                  )}
                </button>

                <div className="min-w-0 flex-1 space-y-1.5 pt-0.5">
                  <div className="flex items-center gap-1">
                    <span className="truncate text-[13px] font-medium text-foreground">
                      {displayHost}
                    </span>
                    <button
                      type="button"
                      onClick={handleCopyUrl}
                      aria-label="Copy deployment URL"
                      className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      {copied ? (
                        <Check className="size-3.5 text-emerald-500" />
                      ) : (
                        <Copy className="size-3.5" strokeWidth={1.6} />
                      )}
                    </button>
                  </div>

                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <span className="inline-flex size-4 items-center justify-center rounded-full bg-foreground text-background">
                      <VercelMark className="size-2" />
                    </span>
                    <span className="tabular-nums">
                      {deployment
                        ? formatUpdatedAgo(deployment.createdAt, nowMs)
                        : "Not published yet"}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 text-xs text-foreground">
                    <span
                      className={`size-2 rounded-full ${
                        deployment
                          ? statusDotClass(deployment.readyState)
                          : "bg-muted-foreground/40"
                      }`}
                      aria-hidden="true"
                    />
                    <span>
                      {deployment
                        ? statusLabel(deployment.readyState)
                        : "Ready to deploy"}
                    </span>
                  </div>
                </div>
              </div>

              {error ? (
                <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  {error}
                </div>
              ) : null}

              {/* Clean menu rows */}
              <div className="divide-y divide-border/50 border-t border-border/60 pt-1">
                <div className="py-1">
                  <button
                    type="button"
                    onClick={() => setEditingDomain((v) => !v)}
                    className="flex h-9 w-full items-center justify-between gap-2 rounded-lg px-2 text-xs text-foreground transition-colors hover:bg-muted/60"
                  >
                    <span className="inline-flex items-center gap-2.5">
                      <Pencil
                        className="size-3.5 text-muted-foreground"
                        strokeWidth={1.6}
                      />
                      <span>Customize Domain</span>
                    </span>
                    <ChevronRight
                      className={`size-3.5 text-muted-foreground transition-transform duration-150 ${
                        editingDomain ? "rotate-90" : ""
                      }`}
                      strokeWidth={1.6}
                    />
                  </button>
                  {editingDomain ? (
                    <div className="mt-1.5 flex items-center gap-1 rounded-lg border border-border bg-muted/25 px-2.5 py-1.5">
                      <input
                        type="text"
                        value={projectName}
                        onChange={(e) => setProjectName(e.target.value)}
                        onKeyDown={(e) => {
                          if (
                            e.key === "Enter" &&
                            !isPublishing &&
                            hasSandbox
                          ) {
                            e.preventDefault();
                            void handleDeploy();
                          }
                        }}
                        placeholder="my-app"
                        aria-label="Project name"
                        className="min-w-0 flex-1 bg-transparent font-mono text-base text-foreground focus:outline-none sm:text-xs"
                      />
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                        .vercel.app
                      </span>
                    </div>
                  ) : null}
                </div>

                <div className="py-1">
                  <button
                    type="button"
                    onClick={() =>
                      setTarget((t) =>
                        t === "production" ? "preview" : "production",
                      )
                    }
                    className="flex h-9 w-full items-center justify-between gap-2 rounded-lg px-2 text-xs text-foreground transition-colors hover:bg-muted/60"
                  >
                    <span className="inline-flex items-center gap-2.5">
                      <Globe
                        className="size-3.5 text-muted-foreground"
                        strokeWidth={1.6}
                      />
                      <span>Environment</span>
                    </span>
                    <span className="inline-flex items-center gap-1 text-muted-foreground">
                      <span>
                        {target === "production" ? "Production" : "Preview"}
                      </span>
                      <ChevronRight className="size-3.5" strokeWidth={1.6} />
                    </span>
                  </button>
                </div>

                {deployment?.inspectorUrl ? (
                  <div className="py-1">
                    <a
                      href={deployment.inspectorUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex h-9 w-full items-center justify-between gap-2 rounded-lg px-2 text-xs text-foreground transition-colors hover:bg-muted/60"
                    >
                      <span className="inline-flex items-center gap-2.5">
                        <Scan
                          className="size-3.5 text-muted-foreground"
                          strokeWidth={1.6}
                        />
                        <span>Inspect on Vercel</span>
                      </span>
                      <ChevronRight
                        className="size-3.5 text-muted-foreground"
                        strokeWidth={1.6}
                      />
                    </a>
                  </div>
                ) : null}

                {deployment ? (
                  <div className="py-1">
                    <button
                      type="button"
                      onClick={() => setShowLogs((v) => !v)}
                      className="flex h-9 w-full items-center justify-between gap-2 rounded-lg px-2 text-xs text-foreground transition-colors hover:bg-muted/60"
                    >
                      <span className="inline-flex items-center gap-2.5">
                        <Terminal
                          className="size-3.5 text-muted-foreground"
                          strokeWidth={1.6}
                        />
                        <span>Build Logs</span>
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
                      <div className="mt-1.5 max-h-36 overflow-auto rounded-lg border border-border/70 bg-muted/25 p-2.5 font-mono text-[11px] leading-relaxed text-foreground/90">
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
                            Waiting for build output…
                          </span>
                        )}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {deployment?.readyState === "ERROR" && onAskAgentToFix ? (
                  <div className="py-1">
                    <button
                      type="button"
                      onClick={handleAskAgentToFix}
                      className="flex h-9 w-full items-center justify-between gap-2 rounded-lg px-2 text-xs font-medium text-destructive transition-colors hover:bg-destructive/10"
                    >
                      <span className="inline-flex items-center gap-2.5">
                        <Wrench className="size-3.5" strokeWidth={1.6} />
                        <span>Ask agent to fix build</span>
                      </span>
                      <ChevronRight className="size-3.5" strokeWidth={1.6} />
                    </button>
                  </div>
                ) : null}
              </div>

              {/* Clean 2-button footer */}
              <div className="grid grid-cols-2 gap-2 border-t border-border/60 pt-3">
                {deployment?.url ? (
                  <a
                    href={deployment.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                  >
                    <span>Visit Site</span>
                    <ArrowUpRight className="size-3.5" strokeWidth={1.6} />
                  </a>
                ) : (
                  <button
                    type="button"
                    disabled
                    className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-border/70 bg-muted/30 px-3 text-xs font-medium text-muted-foreground/60"
                  >
                    <span>Visit Site</span>
                    <ArrowUpRight className="size-3.5" strokeWidth={1.6} />
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => void handleDeploy()}
                  disabled={isPublishing || !hasSandbox}
                  className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-medium text-background transition-opacity duration-150 hover:opacity-90 disabled:opacity-50"
                >
                  {isPublishing ? (
                    <>
                      <Loader2 className="size-3.5 animate-spin" />
                      <span>Publishing</span>
                    </>
                  ) : (
                    <span>{deployment ? "Publish Changes" : "Publish"}</span>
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
