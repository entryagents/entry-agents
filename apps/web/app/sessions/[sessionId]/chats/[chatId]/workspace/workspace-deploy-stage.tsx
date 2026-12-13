"use client";

import { AlertCircle, Loader2, Lock } from "lucide-react";
import type {
  VercelDeploymentSummary,
  VercelVerifiedStatus,
} from "@/lib/vercel/deploy-utils";

interface WorkspaceDeployStageProps {
  deployment: VercelDeploymentSummary | null;
  verifiedStatus: VercelVerifiedStatus | null;
  deploying: boolean;
  activeUrl: string | null;
  previewImage: string | null;
  previewMimeType: "image/jpeg" | "image/png";
  capturingPreview: boolean;
  previewUnavailable: boolean;
  elapsedLabel: string;
}

/**
 * Clean, zero-overlay 16:9 static preview stage for the Deploy modal.
 * - Never iframes the live URL (static server-side capture only).
 * - Never renders Vercel's login page.
 * - Nothing overlaps the screenshot; clicking the thumbnail opens the live site.
 */
export function WorkspaceDeployStage({
  deployment,
  verifiedStatus,
  deploying,
  activeUrl,
  previewImage,
  previewMimeType,
  capturingPreview,
  previewUnavailable,
  elapsedLabel,
}: WorkspaceDeployStageProps) {
  const isBuilding = deploying || verifiedStatus === "building";
  const isFailed = verifiedStatus === "failed";
  const isPrivate = verifiedStatus === "private";

  if (isBuilding) {
    return (
      <div className="flex aspect-[16/9] w-full flex-col items-center justify-center gap-2 rounded-xl border border-[#2A2C31] bg-[#0E0F11] px-6 text-center">
        <Loader2
          className="size-5 animate-spin text-[#E3B341]"
          aria-hidden="true"
        />
        <p className="text-xs font-medium text-[#ECEDEF]">
          {deploying ? "Uploading workspace files…" : "Building deployment…"}
        </p>
        <p className="font-mono text-[11px] tabular-nums text-[#9A9DA5]">
          {elapsedLabel}
        </p>
      </div>
    );
  }

  if (isFailed) {
    return (
      <div className="flex aspect-[16/9] w-full flex-col items-center justify-center gap-2 rounded-xl border border-[#2A2C31] bg-[#0E0F11] px-6 text-center">
        <AlertCircle
          className="size-5 text-[#F85149]"
          strokeWidth={1.6}
          aria-hidden="true"
        />
        <p className="text-xs font-medium text-[#ECEDEF]">Build failed</p>
        <p className="max-w-xs text-xs text-[#9A9DA5]">
          {deployment?.errorMessage ||
            "Review build logs below or ask the agent to fix the error"}
        </p>
      </div>
    );
  }

  if (previewImage && activeUrl) {
    return (
      <a
        href={activeUrl}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Open ${deployment?.name ?? "deployed site"} in a new tab`}
        className="block aspect-[16/9] w-full overflow-hidden rounded-xl border border-[#2A2C31] bg-[#0E0F11] transition-opacity duration-150 hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#ECEDEF]/40"
      >
        {/* oxlint-disable @next/next/no-img-element */}
        <img
          src={`data:${previewMimeType};base64,${previewImage}`}
          alt={`Preview of ${deployment?.name ?? "deployed site"}`}
          className="h-full w-full object-cover object-top"
        />
      </a>
    );
  }

  if (capturingPreview && deployment) {
    return (
      <div className="flex aspect-[16/9] w-full flex-col items-center justify-center gap-2 rounded-xl border border-[#2A2C31] bg-[#0E0F11] px-6 text-center">
        <Loader2
          className="size-4 animate-spin text-[#9A9DA5]"
          aria-hidden="true"
        />
        <p className="text-xs text-[#9A9DA5]">Capturing preview…</p>
      </div>
    );
  }

  if (deployment && (previewUnavailable || isPrivate)) {
    const content = (
      <div className="flex aspect-[16/9] w-full flex-col items-center justify-center gap-2 rounded-xl border border-[#2A2C31] bg-[#0E0F11] px-6 text-center">
        {isPrivate ? (
          <Lock
            className="size-4 text-[#9A9DA5]"
            strokeWidth={1.6}
            aria-hidden="true"
          />
        ) : null}
        <p className="text-xs font-medium text-[#ECEDEF]">
          Preview unavailable
        </p>
        <p className="max-w-xs text-xs text-[#9A9DA5]">
          {isPrivate
            ? "Protected by Vercel Authentication"
            : "Open the site directly to view the live deployment"}
        </p>
      </div>
    );

    if (activeUrl) {
      return (
        <a
          href={activeUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Open deployed site in a new tab"
          className="block transition-opacity duration-150 hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#ECEDEF]/40"
        >
          {content}
        </a>
      );
    }

    return content;
  }

  return (
    <div className="flex aspect-[16/9] w-full flex-col items-center justify-center gap-1.5 rounded-xl border border-[#2A2C31] bg-[#0E0F11] px-6 text-center">
      <p className="text-xs font-medium text-[#ECEDEF]">Not deployed yet</p>
      <p className="max-w-xs text-xs text-[#9A9DA5]">
        Deploy to publish this workspace and capture a verified preview
      </p>
    </div>
  );
}
