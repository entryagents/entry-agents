"use client";

import {
  AlertCircle,
  ArrowUpRight,
  Check,
  Copy,
  ExternalLink,
  Monitor,
  RefreshCw,
} from "lucide-react";
import { useEffect, useRef } from "react";
import type {
  VercelBuildLogLine,
  VercelDeploymentSummary,
  VercelReadyState,
} from "@/lib/vercel/deploy-utils";

interface WorkspaceDeployStageProps {
  deployment: VercelDeploymentSummary | null;
  deploying: boolean;
  displayHost: string;
  logs: VercelBuildLogLine[];
  previewImage: string | null;
  previewMimeType: "image/jpeg" | "image/png";
  capturingPreview: boolean;
  copied: boolean;
  elapsedLabel: string;
  onCopyUrl: () => void;
  onOpenPreviewUrl?: (url: string) => void;
  onRefreshPreview: () => void;
}

const BUILD_STEPS = [
  { id: "upload", label: "Upload" },
  { id: "queue", label: "Queue" },
  { id: "build", label: "Build" },
  { id: "ready", label: "Live" },
] as const;

function getActiveStepIndex(
  deploying: boolean,
  state: VercelReadyState | undefined,
): number {
  if (deploying && !state) return 0;
  switch (state) {
    case "QUEUED":
    case "INITIALIZING":
      return 1;
    case "BUILDING":
      return 2;
    case "READY":
      return 3;
    default:
      return 0;
  }
}

function VercelTriangle({ className }: { className?: string }) {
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
 * Full-width 16:9 release stage for the workspace Vercel deployment modal.
 * Switches cleanly between target preview, live 4-step build console,
 * error console, and captured live site screenshot.
 */
export function WorkspaceDeployStage({
  deployment,
  deploying,
  displayHost,
  logs,
  previewImage,
  previewMimeType,
  capturingPreview,
  copied,
  elapsedLabel,
  onCopyUrl,
  onOpenPreviewUrl,
  onRefreshPreview,
}: WorkspaceDeployStageProps) {
  const logContainerRef = useRef<HTMLDivElement | null>(null);

  const isBuilding =
    deploying ||
    (deployment !== null &&
      deployment.readyState !== "READY" &&
      deployment.readyState !== "ERROR" &&
      deployment.readyState !== "CANCELED");

  useEffect(() => {
    if (!logContainerRef.current) return;
    logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
  }, [logs.length]);

  // 1. Live building console with 4-step progress strip + readable mono output
  if (isBuilding) {
    const activeStep = getActiveStepIndex(deploying, deployment?.readyState);
    return (
      <div className="flex aspect-[16/9] w-full flex-col overflow-hidden rounded-xl border border-border/70 bg-muted/20">
        <div className="flex items-center justify-between gap-3 border-b border-border/60 bg-background/60 px-3.5 py-2.5">
          <div className="flex items-center gap-1.5 sm:gap-2">
            {BUILD_STEPS.map((step, index) => {
              const done = index < activeStep;
              const active = index === activeStep;
              return (
                <div key={step.id} className="flex items-center gap-1.5">
                  <span
                    className={`text-xs transition-colors ${
                      active
                        ? "font-medium text-foreground"
                        : done
                          ? "text-muted-foreground"
                          : "text-muted-foreground/50"
                    }`}
                  >
                    {step.label}
                  </span>
                  {index < BUILD_STEPS.length - 1 ? (
                    <span
                      className="text-[10px] text-border"
                      aria-hidden="true"
                    >
                      /
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
            {elapsedLabel}
          </span>
        </div>

        <div
          ref={logContainerRef}
          className="min-h-0 flex-1 overflow-y-auto px-3.5 py-2.5 font-mono text-[11px] leading-relaxed text-foreground/90"
        >
          {logs.length > 0 ? (
            logs.map((line) => (
              <div
                key={line.id}
                className={`whitespace-pre-wrap break-words ${
                  line.type === "stderr" || line.type === "error"
                    ? "text-destructive"
                    : "text-foreground/85"
                }`}
              >
                {line.text}
              </div>
            ))
          ) : (
            <div className="text-muted-foreground">
              {deploying
                ? "Collecting workspace files and uploading to Vercel…"
                : "Waiting for Vercel build runner…"}
            </div>
          )}
        </div>
      </div>
    );
  }

  // 2. Build error console with readable error tail
  if (deployment?.readyState === "ERROR") {
    return (
      <div className="flex aspect-[16/9] w-full flex-col overflow-hidden rounded-xl border border-destructive/30 bg-destructive/[0.03]">
        <div className="flex items-center justify-between gap-2 border-b border-destructive/20 px-3.5 py-2">
          <div className="flex min-w-0 items-center gap-2 text-xs font-medium text-destructive">
            <AlertCircle className="size-3.5 shrink-0" strokeWidth={1.6} />
            <span className="truncate">
              {deployment.errorMessage || "Build failed on Vercel"}
            </span>
          </div>
          {deployment.inspectorUrl ? (
            <a
              href={deployment.inspectorUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              <span>Inspect</span>
              <ExternalLink className="size-3" strokeWidth={1.6} />
            </a>
          ) : null}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-2.5 font-mono text-[11px] leading-relaxed text-foreground/85">
          {logs.length > 0 ? (
            logs.slice(-16).map((line) => (
              <div
                key={line.id}
                className={`whitespace-pre-wrap break-words ${
                  line.type === "stderr" || line.type === "error"
                    ? "text-destructive"
                    : ""
                }`}
              >
                {line.text}
              </div>
            ))
          ) : (
            <div className="text-muted-foreground">
              No build logs returned by Vercel. Open Inspect to view full output
            </div>
          )}
        </div>
      </div>
    );
  }

  // 3. Live READY deployment with full 16:9 preview screenshot
  if (deployment?.readyState === "READY" && deployment.url) {
    return (
      <div className="group relative aspect-[16/9] w-full overflow-hidden rounded-xl border border-border/70 bg-muted/20">
        {previewImage ? (
          /* oxlint-disable @next/next/no-img-element */
          <img
            src={`data:${previewMimeType};base64,${previewImage}`}
            alt={`Live preview of ${deployment.name}`}
            className="h-full w-full object-cover object-top"
          />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2.5 px-6 text-center">
            <div className="flex size-9 items-center justify-center rounded-full bg-background border border-border/70 text-foreground">
              <VercelTriangle className="size-3.5" />
            </div>
            <div className="space-y-1">
              <p className="font-mono text-xs font-medium text-foreground">
                {displayHost}
              </p>
              <p className="text-xs text-muted-foreground">
                {capturingPreview
                  ? "Capturing live preview…"
                  : "Deployment is live on Vercel"}
              </p>
            </div>
          </div>
        )}

        {/* Quiet bottom toolbar over preview */}
        <div className="absolute inset-x-2.5 bottom-2.5 flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/92 px-2.5 py-1.5 backdrop-blur-sm">
          <span className="truncate font-mono text-[11px] text-foreground">
            {displayHost}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={onCopyUrl}
              aria-label="Copy deployment URL"
              className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              {copied ? (
                <Check className="size-3.5 text-foreground" strokeWidth={1.6} />
              ) : (
                <Copy className="size-3.5" strokeWidth={1.6} />
              )}
            </button>
            <button
              type="button"
              onClick={onRefreshPreview}
              disabled={capturingPreview}
              aria-label="Refresh preview screenshot"
              className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
            >
              <RefreshCw
                className={`size-3.5 ${capturingPreview ? "animate-spin" : ""}`}
                strokeWidth={1.6}
              />
            </button>
            {onOpenPreviewUrl ? (
              <button
                type="button"
                onClick={() => onOpenPreviewUrl(deployment.url!)}
                aria-label="Open in workspace browser"
                className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <Monitor className="size-3.5" strokeWidth={1.6} />
              </button>
            ) : null}
            <a
              href={deployment.url}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Open live site in new tab"
              className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <ArrowUpRight className="size-3.5" strokeWidth={1.6} />
            </a>
          </div>
        </div>
      </div>
    );
  }

  // 4. Clean pre-deploy target preview stage
  return (
    <div className="flex aspect-[16/9] w-full max-w-full min-w-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-muted/20">
      <div className="flex min-w-0 items-center gap-2 border-b border-border/60 bg-background/60 px-3 py-2">
        <div className="flex shrink-0 items-center gap-1" aria-hidden="true">
          <span className="size-2 rounded-full bg-border" />
          <span className="size-2 rounded-full bg-border" />
          <span className="size-2 rounded-full bg-border" />
        </div>
        <div className="min-w-0 flex-1 truncate rounded-md bg-muted/60 px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
          https://{displayHost}
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-1.5 px-4 py-3 text-center">
        <div className="flex size-8 items-center justify-center rounded-full border border-border/70 bg-background text-foreground">
          <VercelTriangle className="size-3" />
        </div>
        <p className="text-xs font-medium text-foreground">
          Ready to publish to Vercel
        </p>
        <p className="max-w-[260px] text-[11px] leading-snug text-muted-foreground">
          Uploads workspace source files and builds on your connected Vercel
          account
        </p>
      </div>
    </div>
  );
}
