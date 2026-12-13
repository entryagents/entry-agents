"use client";

import type { UIMessage } from "ai";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  CloudUpload,
  Copy,
  Loader2,
  Lock,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type {
  VercelDeployGetResponse,
  VercelDeployPatchResponse,
  VercelDeployPostResponse,
} from "@/app/api/sessions/[sessionId]/vercel-deploy/route";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { authClient } from "@/lib/auth/client";
import {
  type DeployEnvironment,
  type DeployProviderId,
  getDeployProvider,
  listAvailableDeployProviders,
} from "@/lib/deploy/provider";
import {
  sanitizeVercelProjectName,
  type VercelBuildLogLine,
  type VercelDeploymentSummary,
  type VercelDeploymentVisibility,
  type VercelReadyState,
  type VercelTeamSummary,
  type VercelVerifiedStatus,
} from "@/lib/vercel/deploy-utils";
import { WorkspaceDeployStage } from "./workspace-deploy-stage";

type Props = {
  sessionId: string;
  hasSandbox: boolean;
  messages?: UIMessage[];
  onOpenChange?: (open: boolean) => void;
  onAskAgentToFix?: (prompt: string) => void;
};

const POLL_INTERVAL_MS = 3000;
const VISIBILITY_STORAGE_PREFIX = "entry.deploy.visibility.";

function isTerminalReadyState(state: VercelReadyState): boolean {
  return state === "READY" || state === "ERROR" || state === "CANCELED";
}

function formatDeployedAgo(createdAt: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - createdAt) / 1000));
  if (sec < 45) return "Deployed just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `Deployed ${min} min ago`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return `Deployed ${hrs} hr ago`;
  const days = Math.floor(hrs / 24);
  return `Deployed ${days}d ago`;
}

function formatShortAgo(createdAt: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - createdAt) / 1000));
  if (sec < 45) return "Just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} min ago`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return `${hrs} hr ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function formatExactTimestamp(createdAt: number): string {
  try {
    return new Date(createdAt).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    });
  } catch {
    return new Date(createdAt).toISOString();
  }
}

function formatElapsed(startMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return min > 0 ? `${min}m ${String(rem).padStart(2, "0")}s` : `${rem}s`;
}

function readStoredVisibility(projectSlug: string): VercelDeploymentVisibility {
  if (typeof window === "undefined" || !projectSlug) return "public";
  try {
    const raw = window.localStorage.getItem(
      `${VISIBILITY_STORAGE_PREFIX}${projectSlug}`,
    );
    return raw === "private" ? "private" : "public";
  } catch {
    return "public";
  }
}

function writeStoredVisibility(
  projectSlug: string,
  visibility: VercelDeploymentVisibility,
) {
  if (typeof window === "undefined" || !projectSlug) return;
  try {
    window.localStorage.setItem(
      `${VISIBILITY_STORAGE_PREFIX}${projectSlug}`,
      visibility,
    );
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function StatusBadge({ status }: { status: VercelVerifiedStatus }) {
  if (status === "live") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-[#12261A] px-2.5 py-0.5 text-xs font-medium text-[#3FB950]">
        <span
          className="size-1.5 rounded-full bg-[#3FB950]"
          aria-hidden="true"
        />
        <span>Live</span>
      </span>
    );
  }
  if (status === "building") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-[#292112] px-2.5 py-0.5 text-xs font-medium text-[#E3B341]">
        <span
          className="size-1.5 rounded-full bg-[#E3B341]"
          aria-hidden="true"
        />
        <span>Building</span>
      </span>
    );
  }
  if (status === "failed") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-[#2D1416] px-2.5 py-0.5 text-xs font-medium text-[#F85149]">
        <span
          className="size-1.5 rounded-full bg-[#F85149]"
          aria-hidden="true"
        />
        <span>Failed</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-[#22242A] px-2.5 py-0.5 text-xs font-medium text-[#D0D4DC]">
      <Lock className="size-3" strokeWidth={1.7} aria-hidden="true" />
      <span>Private</span>
    </span>
  );
}

function rowDotColor(dep: VercelDeploymentSummary): string {
  if (dep.verifiedStatus === "live") return "bg-[#3FB950]";
  if (dep.verifiedStatus === "private") return "bg-[#9A9DA5]";
  if (dep.readyState === "ERROR" || dep.readyState === "CANCELED") {
    return "bg-[#F85149]";
  }
  if (dep.readyState === "READY") return "bg-[#3FB950]";
  return "bg-[#E3B341]";
}

/**
 * Multi-provider-ready Deployment modal (Vercel active; architected for up to
 * 8 providers via `lib/deploy/provider.ts`).
 *
 * - Mobile (< 640px): bottom sheet with drag handle + drag-to-dismiss, no close X,
 *   scrollable body, sticky Visit site + Redeploy action bar with safe-area padding,
 *   44px touch targets, hides in-app browser URL bar while open.
 * - Desktop (>= 640px): centered max-w-[760px] dialog, 2-column layout
 *   (left: static 16:9 thumbnail + full wrapping URL; right: Visibility,
 *   inline Recent deployments, Build logs), right-aligned footer.
 */
export function WorkspaceDeployDialog({
  sessionId,
  hasSandbox,
  messages = [],
  onOpenChange,
  onAskAgentToFix,
}: Props) {
  const [open, setOpen] = useState(false);
  const [providerId, setProviderId] = useState<DeployProviderId>("vercel");
  const availableProviders = useMemo(() => listAvailableDeployProviders(), []);
  const activeProvider = getDeployProvider(providerId);

  const [loadingConfig, setLoadingConfig] = useState(false);
  const [connected, setConnected] = useState<boolean | null>(null);
  const [projectName, setProjectName] = useState("");
  const [linkedTeamId, setLinkedTeamId] = useState<string | null>(null);
  const [teams, setTeams] = useState<VercelTeamSummary[]>([]);
  const [target, setTarget] = useState<DeployEnvironment>("production");
  const [visibility, setVisibility] =
    useState<VercelDeploymentVisibility>("public");
  const [updatingVisibility, setUpdatingVisibility] = useState(false);
  const [publicWarningVisible, setPublicWarningVisible] = useState(false);

  const [deploying, setDeploying] = useState(false);
  const [deployStartedAt, setDeployStartedAt] = useState<number | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [allDeployments, setAllDeployments] = useState<
    VercelDeploymentSummary[]
  >([]);
  const [selectedIdByTarget, setSelectedIdByTarget] = useState<
    Partial<Record<DeployEnvironment, string>>
  >({});

  const [logs, setLogs] = useState<VercelBuildLogLine[]>([]);
  const [showLogs, setShowLogs] = useState(false);
  const [previewByDeploymentId, setPreviewByDeploymentId] = useState<
    Record<
      string,
      {
        image: string | null;
        mimeType: "image/jpeg" | "image/png";
        unavailable: boolean;
      }
    >
  >({});
  const [capturingPreview, setCapturingPreview] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [showExactTimeMobile, setShowExactTimeMobile] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Mobile bottom-sheet drag-to-dismiss state
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const dragStartYRef = useRef<number | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const capturedKeyRef = useRef<Set<string>>(new Set());
  const lastSyncedAgentDeployUrlRef = useRef<string | null>(null);

  const setDialogOpen = useCallback(
    (next: boolean) => {
      setOpen(next);
      setDragOffsetY(0);
      dragStartYRef.current = null;
      onOpenChange?.(next);
    },
    [onOpenChange],
  );

  // Sync deployments triggered by the agent (`vercel_cli` / `vercel_api`) in real time.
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
    const derivedName = sanitizeVercelProjectName(
      host.split(".")[0] || "entry-app",
    );
    const synced: VercelDeploymentSummary = {
      id: `agent-${host}`,
      name: derivedName,
      url: latestUrl,
      inspectorUrl: null,
      readyState: "READY",
      readySubstate: "PROMOTED",
      target: "production",
      createdAt: Date.now(),
      errorMessage: null,
      verifiedStatus: undefined,
    };
    setAllDeployments((prev) => {
      if (prev.some((d) => d.url === latestUrl)) return prev;
      return [synced, ...prev].slice(0, 12);
    });
  }, [messages]);

  const envDeployments = useMemo(
    () => allDeployments.filter((d) => d.target === target).slice(0, 3),
    [allDeployments, target],
  );

  const currentDeployment = useMemo(() => {
    const pickedId = selectedIdByTarget[target];
    if (pickedId) {
      const found = envDeployments.find((d) => d.id === pickedId);
      if (found) return found;
    }
    return envDeployments[0] ?? null;
  }, [envDeployments, selectedIdByTarget, target]);

  const verifiedStatus: VercelVerifiedStatus | null = useMemo(() => {
    if (deploying) return "building";
    if (!currentDeployment) return null;
    if (currentDeployment.verifiedStatus) {
      return currentDeployment.verifiedStatus;
    }
    if (
      currentDeployment.readyState === "ERROR" ||
      currentDeployment.readyState === "CANCELED"
    ) {
      return "failed";
    }
    if (currentDeployment.readyState !== "READY") return "building";
    return visibility === "private" ? "private" : "building";
  }, [currentDeployment, deploying, visibility]);

  // Auto-open build logs on failure.
  useEffect(() => {
    if (verifiedStatus === "failed") {
      setShowLogs(true);
    }
  }, [verifiedStatus]);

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
      const resolvedSlug = data.suggestedProjectName || "entry-app";
      setProjectName((prev) => prev || resolvedSlug);

      const hasExisting = (data.recentDeployments?.length ?? 0) > 0;
      if (hasExisting) {
        setVisibility(data.visibility);
        writeStoredVisibility(resolvedSlug, data.visibility);
      } else {
        setVisibility(readStoredVisibility(resolvedSlug));
      }

      if (data.recentDeployments && data.recentDeployments.length > 0) {
        setAllDeployments(data.recentDeployments);
      }
    } catch {
      setError("Could not load Vercel deployment status");
    } finally {
      setLoadingConfig(false);
    }
  }, [sessionId]);

  // Hydrate fresh status every time the modal opens so everything is real-time.
  useEffect(() => {
    if (open) {
      void loadConfig();
    }
  }, [open, loadConfig]);

  useEffect(() => {
    if (!open) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [open]);

  const pollStatus = useCallback(
    async (
      deploymentId: string,
      capturePreview: boolean,
      overrideProjectName?: string,
    ) => {
      if (deploymentId.startsWith("agent-")) return;
      if (capturePreview) setCapturingPreview(true);
      try {
        const qs = new URLSearchParams({
          deploymentId,
          logs: "1",
          ...(overrideProjectName || projectName
            ? { projectName: overrideProjectName || projectName }
            : {}),
          ...(linkedTeamId ? { teamId: linkedTeamId } : {}),
          ...(capturePreview ? { capturePreview: "1" } : {}),
        });
        const res = await fetch(
          `/api/sessions/${sessionId}/vercel-deploy?${qs.toString()}`,
          { cache: "no-store" },
        );
        const data = (await res.json()) as VercelDeployGetResponse;
        if (data.visibility) {
          setVisibility(data.visibility);
        }
        if (data.deployment) {
          const updated = data.deployment;
          setAllDeployments((prev) => {
            const exists = prev.some((d) => d.id === updated.id);
            if (!exists) return [updated, ...prev].slice(0, 12);
            return prev.map((d) => (d.id === updated.id ? updated : d));
          });
        }
        if (data.logs) setLogs(data.logs);
        if (
          data.previewImage !== undefined ||
          data.previewUnavailable !== undefined
        ) {
          setPreviewByDeploymentId((prev) => ({
            ...prev,
            [deploymentId]: {
              image: data.previewImage ?? null,
              mimeType: data.previewMimeType ?? "image/jpeg",
              unavailable: Boolean(
                data.previewUnavailable || !data.previewImage,
              ),
            },
          }));
        }
        if (data.error) setError(data.error);
      } catch {
        // Keep polling silently on transient network hiccups
      } finally {
        if (capturePreview) setCapturingPreview(false);
      }
    },
    [linkedTeamId, projectName, sessionId],
  );

  // Live poll while active deployment is building or awaiting verification.
  useEffect(() => {
    if (!currentDeployment) return;
    const stillBuilding = !isTerminalReadyState(currentDeployment.readyState);
    if (!stillBuilding) return;
    const id = window.setInterval(() => {
      void pollStatus(currentDeployment.id, false);
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [currentDeployment, pollStatus]);

  // Automatically verify + capture static thumbnail whenever a READY deployment
  // is viewed or its visibility changes — no manual refresh button needed.
  useEffect(() => {
    if (
      !open ||
      !currentDeployment ||
      currentDeployment.readyState !== "READY" ||
      !currentDeployment.url ||
      currentDeployment.id.startsWith("agent-")
    ) {
      return;
    }
    const captureKey = `${currentDeployment.id}:${visibility}`;
    if (capturedKeyRef.current.has(captureKey)) return;
    capturedKeyRef.current.add(captureKey);
    void pollStatus(currentDeployment.id, true);
  }, [open, currentDeployment, visibility, pollStatus]);

  // Auto-fetch logs when viewing a failed deployment with empty log buffer.
  useEffect(() => {
    if (
      open &&
      currentDeployment?.readyState === "ERROR" &&
      logs.length === 0 &&
      !currentDeployment.id.startsWith("agent-")
    ) {
      void pollStatus(currentDeployment.id, false);
    }
  }, [open, currentDeployment, logs.length, pollStatus]);

  const handleVisibilityChange = async (next: VercelDeploymentVisibility) => {
    if (next === visibility || updatingVisibility) return;

    const slug = sanitizeVercelProjectName(projectName || "entry-app");
    writeStoredVisibility(slug, next);

    // Warn whenever turning protection off on a project with existing deployments.
    if (next === "public" && allDeployments.length > 0) {
      setPublicWarningVisible(true);
    } else {
      setPublicWarningVisible(false);
    }

    // If no deployment exists yet, just save the preference for first deploy.
    if (allDeployments.length === 0) {
      setVisibility(next);
      return;
    }

    setUpdatingVisibility(true);
    setError(null);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/vercel-deploy`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectName: currentDeployment?.name || slug,
          teamId: linkedTeamId,
          visibility: next,
          deploymentId: currentDeployment?.id,
          url: currentDeployment?.url ?? undefined,
          capturePreview: true,
        }),
      });
      const data = (await res.json()) as VercelDeployPatchResponse;
      if (!res.ok || !data.ok) {
        const msg =
          data.error || "Could not update project visibility on Vercel";
        setError(msg);
        toast.error(msg);
        return;
      }

      const appliedVisibility = data.visibility ?? next;
      setVisibility(appliedVisibility);
      writeStoredVisibility(slug, appliedVisibility);

      if (currentDeployment) {
        const nextStatus = data.verifiedStatus;
        if (nextStatus) {
          setAllDeployments((prev) =>
            prev.map((d) =>
              d.id === currentDeployment.id
                ? { ...d, verifiedStatus: nextStatus }
                : d,
            ),
          );
        }
        if (
          data.previewImage !== undefined ||
          data.previewUnavailable !== undefined
        ) {
          capturedKeyRef.current.add(
            `${currentDeployment.id}:${appliedVisibility}`,
          );
          setPreviewByDeploymentId((prev) => ({
            ...prev,
            [currentDeployment.id]: {
              image: data.previewImage ?? null,
              mimeType: data.previewMimeType ?? "image/jpeg",
              unavailable: Boolean(
                data.previewUnavailable || !data.previewImage,
              ),
            },
          }));
        }
      }

      toast.success(
        appliedVisibility === "public"
          ? "Project is now public"
          : "Project is now private (Vercel login required)",
      );
    } catch {
      const msg = "Could not reach Vercel to update visibility";
      setError(msg);
      toast.error(msg);
    } finally {
      setUpdatingVisibility(false);
    }
  };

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
    const slug = sanitizeVercelProjectName(projectName || "entry-app");
    setProjectName(slug);
    setDeploying(true);
    setDeployStartedAt(Date.now());
    setNowMs(Date.now());
    setError(null);
    setLogs([]);
    setShowLogs(false);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/vercel-deploy`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectName: slug,
          target,
          teamId: linkedTeamId,
          visibility,
        }),
      });
      const data = (await res.json()) as VercelDeployPostResponse;
      if (!res.ok || !data.ok || !data.deployment) {
        const msg = data.error || "Could not start Vercel deployment";
        setError(msg);
        toast.error(msg);
        return;
      }
      if (data.usedTeamId !== undefined) {
        setLinkedTeamId(data.usedTeamId);
      }
      if (data.visibilityError) {
        setError(
          `Deployment started, but visibility could not be updated: ${data.visibilityError}`,
        );
      }
      const created = data.deployment;
      setAllDeployments((prev) =>
        [created, ...prev.filter((d) => d.id !== created.id)].slice(0, 12),
      );
      setSelectedIdByTarget((prev) => ({ ...prev, [target]: created.id }));
      setNowMs(Date.now());
    } catch {
      const msg = "Could not reach deployment service";
      setError(msg);
      toast.error(msg);
    } finally {
      setDeploying(false);
    }
  };

  const activeUrl =
    currentDeployment?.url ??
    (projectName
      ? `https://${sanitizeVercelProjectName(projectName)}${activeProvider.domainSuffix}`
      : null);

  const handleCopyUrl = () => {
    if (!activeUrl) return;
    void navigator.clipboard?.writeText(activeUrl);
    setCopied(true);
    toast.success("URL copied");
    window.setTimeout(() => setCopied(false), 1800);
  };

  const handleAskAgentToFix = () => {
    if (!onAskAgentToFix || !currentDeployment) return;
    const tail = logs
      .slice(-16)
      .map((l) => l.text)
      .join("\n");
    const summary = currentDeployment.errorMessage
      ? `${currentDeployment.errorMessage}\n\n${tail}`
      : tail;
    onAskAgentToFix(
      `The Vercel deployment for "${currentDeployment.name}" failed. Fix the build error below and verify locally:\n\n\`\`\`\n${summary.slice(0, 1800) || "Build failed on Vercel"}\n\`\`\``,
    );
    setDialogOpen(false);
  };

  const isPublishing = deploying || verifiedStatus === "building";
  const canVisitSite = Boolean(
    currentDeployment?.url &&
    (verifiedStatus === "live" || verifiedStatus === "private"),
  );
  const redeployLabel = currentDeployment
    ? `Redeploy to ${target}`
    : `Deploy to ${target}`;

  const currentThumb = currentDeployment
    ? previewByDeploymentId[currentDeployment.id]
    : undefined;

  const elapsedLabel = formatElapsed(
    deployStartedAt ?? currentDeployment?.createdAt ?? nowMs,
    nowMs,
  );

  const isAuthOrScopeError =
    error !== null &&
    /scope|re-authenticate|not authorized|expired|reconnect/i.test(error);

  const logSummaryLabel =
    verifiedStatus === "failed"
      ? "Failed"
      : isPublishing
        ? "Running"
        : currentDeployment
          ? "Passed"
          : "No runs";

  // Mobile sheet drag-to-dismiss touch handlers on the handle header
  const handleTouchStart = (e: React.TouchEvent) => {
    const touch = e.touches[0];
    if (!touch) return;
    dragStartYRef.current = touch.clientY;
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (dragStartYRef.current === null) return;
    const touch = e.touches[0];
    if (!touch) return;
    const delta = Math.max(0, touch.clientY - dragStartYRef.current);
    setDragOffsetY(delta);
  };

  const handleTouchEnd = () => {
    if (dragStartYRef.current === null) return;
    if (dragOffsetY > 80) {
      setDialogOpen(false);
    } else {
      setDragOffsetY(0);
    }
    dragStartYRef.current = null;
  };

  const envSwitch = (
    <div
      className="inline-flex rounded-lg border border-[#2A2C31] bg-[#0E0F11] p-0.5 text-xs"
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
            className={`min-h-[32px] rounded-md px-3 text-xs font-medium transition-colors duration-150 ${
              active
                ? "bg-[#24262B] text-[#ECEDEF]"
                : "text-[#9A9DA5] hover:text-[#ECEDEF]"
            }`}
          >
            {env === "production" ? "Production" : "Preview"}
          </button>
        );
      })}
    </div>
  );

  const visitSiteAction =
    canVisitSite && currentDeployment?.url ? (
      <a
        href={currentDeployment.url}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-lg bg-[#ECEDEF] px-4 text-xs font-medium text-[#0E0F11] transition-opacity duration-150 hover:opacity-90 sm:min-h-[36px] sm:w-auto"
      >
        <span>Visit site</span>
        <ArrowUpRight
          className="size-3.5"
          strokeWidth={1.7}
          aria-hidden="true"
        />
      </a>
    ) : (
      <button
        type="button"
        disabled
        className="inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-lg bg-[#ECEDEF]/20 px-4 text-xs font-medium text-[#9A9DA5] sm:min-h-[36px] sm:w-auto"
      >
        <span>Visit site</span>
        <ArrowUpRight
          className="size-3.5"
          strokeWidth={1.7}
          aria-hidden="true"
        />
      </button>
    );

  const redeployAction = (
    <button
      type="button"
      onClick={() => void handleDeploy()}
      disabled={isPublishing || !hasSandbox}
      className="inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-lg border border-[#2A2C31] bg-[#1E2025] px-4 text-xs font-medium text-[#ECEDEF] transition-colors duration-150 hover:bg-[#262930] disabled:opacity-50 sm:min-h-[36px] sm:w-auto"
    >
      {isPublishing ? (
        <>
          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
          <span>Deploying…</span>
        </>
      ) : (
        <span>{redeployLabel}</span>
      )}
    </button>
  );

  return (
    <>
      <button
        type="button"
        className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-border/70 bg-background px-2.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted/60"
        onClick={() => setDialogOpen(true)}
        aria-label="Deploy"
      >
        {isPublishing ? (
          <Loader2 size={14} className="animate-spin" aria-hidden="true" />
        ) : (
          <CloudUpload size={14} strokeWidth={1.6} aria-hidden="true" />
        )}
        <span>Deploy</span>
      </button>

      <Dialog open={open} onOpenChange={setDialogOpen}>
        <DialogContent
          showCloseButton={false}
          style={
            dragOffsetY > 0
              ? { transform: `translateY(${dragOffsetY}px)` }
              : undefined
          }
          className="fixed inset-x-0 bottom-0 top-auto left-0 right-0 flex max-h-[90dvh] w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-t-2xl rounded-b-none border border-[#2A2C31] bg-[#17181B] p-0 font-sans text-[#ECEDEF] shadow-2xl sm:inset-auto sm:left-1/2 sm:top-1/2 sm:max-h-[88dvh] sm:w-[calc(100vw-32px)] sm:max-w-[760px] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-2xl"
        >
          {/* Mobile drag handle (drag down to dismiss, no close X on mobile) */}
          <div
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            className="flex shrink-0 cursor-grab justify-center pb-1 pt-2.5 sm:hidden"
            aria-hidden="true"
          >
            <span className="h-1 w-10 rounded-full bg-[#3A3D45]" />
          </div>

          {/* Header */}
          <div
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            className="flex shrink-0 flex-col gap-3 border-b border-[#2A2C31] px-4 pb-3.5 pt-2 sm:flex-row sm:items-center sm:justify-between sm:px-6 sm:py-4"
          >
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2.5">
                <DialogTitle className="text-sm font-medium text-[#ECEDEF]">
                  Deploy to {activeProvider.label}
                </DialogTitle>
                {verifiedStatus ? (
                  <StatusBadge status={verifiedStatus} />
                ) : null}
              </div>

              {currentDeployment ? (
                <button
                  type="button"
                  title={formatExactTimestamp(currentDeployment.createdAt)}
                  onTouchStart={() => {
                    longPressTimerRef.current = window.setTimeout(
                      () => setShowExactTimeMobile(true),
                      450,
                    );
                  }}
                  onTouchEnd={() => {
                    if (longPressTimerRef.current) {
                      window.clearTimeout(longPressTimerRef.current);
                    }
                  }}
                  onClick={() => setShowExactTimeMobile((v) => !v)}
                  className="block text-left text-xs tabular-nums text-[#9A9DA5] transition-colors hover:text-[#ECEDEF]"
                >
                  {showExactTimeMobile
                    ? formatExactTimestamp(currentDeployment.createdAt)
                    : formatDeployedAgo(currentDeployment.createdAt, nowMs)}
                </button>
              ) : (
                <p className="text-xs text-[#9A9DA5]">
                  Publish directly from this workspace
                </p>
              )}
            </div>

            <div className="flex items-center justify-between gap-2.5 sm:justify-end">
              {availableProviders.length > 1 ? (
                <select
                  aria-label="Deployment provider"
                  value={providerId}
                  onChange={(e) =>
                    setProviderId(e.target.value as DeployProviderId)
                  }
                  className="h-8 rounded-lg border border-[#2A2C31] bg-[#0E0F11] px-2.5 text-xs text-[#ECEDEF]"
                >
                  {availableProviders.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              ) : null}

              {connected ? envSwitch : null}

              {/* Close X: desktop only (>= 640px) */}
              <button
                type="button"
                onClick={() => setDialogOpen(false)}
                aria-label="Close deploy dialog"
                className="hidden size-8 shrink-0 items-center justify-center rounded-lg text-[#9A9DA5] transition-colors duration-150 hover:bg-[#24262B] hover:text-[#ECEDEF] sm:inline-flex"
              >
                <X className="size-4" strokeWidth={1.6} aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Scrollable Body */}
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
            {loadingConfig && connected === null ? (
              <div className="flex items-center justify-center gap-2 py-12 text-xs text-[#9A9DA5]">
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                <span>Checking Vercel connection…</span>
              </div>
            ) : connected === false ? (
              <div className="mx-auto max-w-sm space-y-4 py-6 text-center">
                <p className="text-xs leading-relaxed text-[#9A9DA5]">
                  Connect your Vercel account in Settings to deploy this
                  workspace directly to your own URL.
                </p>
                <Link
                  href="/settings/accounts"
                  className="inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-lg bg-[#ECEDEF] px-4 text-xs font-medium text-[#0E0F11] transition-opacity duration-150 hover:opacity-90 sm:min-h-[36px]"
                >
                  <span>Connect Vercel in Settings</span>
                  <ArrowUpRight className="size-3.5" strokeWidth={1.6} />
                </Link>
              </div>
            ) : (
              <div className="space-y-4">
                {error ? (
                  <div className="space-y-2.5 rounded-xl border border-[#F85149]/35 bg-[#2D1416] px-3.5 py-3 text-xs text-[#FFB4AE]">
                    <p className="break-words leading-relaxed">{error}</p>
                    {isAuthOrScopeError ? (
                      <button
                        type="button"
                        disabled={reconnecting}
                        onClick={() => void handleReconnectVercel()}
                        className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-[#F85149] px-3 text-xs font-medium text-[#0E0F11] transition-opacity hover:opacity-90 disabled:opacity-60"
                      >
                        {reconnecting ? (
                          <Loader2
                            className="size-3.5 animate-spin"
                            aria-hidden="true"
                          />
                        ) : null}
                        <span>Reconnect Vercel and grant team access</span>
                      </button>
                    ) : null}
                  </div>
                ) : null}

                {/* Responsive layout: single column on mobile, 2 columns on desktop (>= 640px) */}
                <div className="grid grid-cols-1 gap-5 sm:grid-cols-[1.15fr_1fr] sm:items-start">
                  {/* LEFT COLUMN: Static 16:9 thumbnail + full wrapping URL + ONE copy button */}
                  <div className="min-w-0 space-y-3">
                    <WorkspaceDeployStage
                      deployment={currentDeployment}
                      verifiedStatus={verifiedStatus}
                      deploying={deploying}
                      activeUrl={currentDeployment?.url ?? null}
                      previewImage={currentThumb?.image ?? null}
                      previewMimeType={currentThumb?.mimeType ?? "image/jpeg"}
                      capturingPreview={capturingPreview}
                      previewUnavailable={Boolean(currentThumb?.unavailable)}
                      elapsedLabel={elapsedLabel}
                    />

                    {/* Full monospace URL (wrapping, never truncated) + ONE Copy button */}
                    {activeUrl ? (
                      <div className="flex items-start justify-between gap-2.5 rounded-xl border border-[#2A2C31] bg-[#0E0F11] px-3.5 py-3">
                        <a
                          href={activeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="min-w-0 flex-1 break-all font-mono text-xs leading-relaxed text-[#ECEDEF] underline-offset-2 hover:underline"
                        >
                          {activeUrl}
                        </a>
                        <button
                          type="button"
                          onClick={handleCopyUrl}
                          aria-label="Copy deployment URL"
                          className="inline-flex min-h-[36px] min-w-[36px] shrink-0 items-center justify-center rounded-lg border border-[#2A2C31] bg-[#17181B] text-[#9A9DA5] transition-colors duration-150 hover:text-[#ECEDEF]"
                        >
                          {copied ? (
                            <Check
                              className="size-3.5 text-[#3FB950]"
                              strokeWidth={1.8}
                              aria-hidden="true"
                            />
                          ) : (
                            <Copy
                              className="size-3.5"
                              strokeWidth={1.6}
                              aria-hidden="true"
                            />
                          )}
                        </button>
                      </div>
                    ) : null}
                  </div>

                  {/* RIGHT COLUMN: Visibility, Team (if multiple), Recent deployments inline, Build logs */}
                  <div className="min-w-0 space-y-4">
                    {/* Visibility control: Public | Private */}
                    {activeProvider.capabilities.supportsVisibilityToggle ? (
                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium text-[#ECEDEF]">
                            Visibility
                          </span>
                          {updatingVisibility ? (
                            <span className="inline-flex items-center gap-1.5 text-[11px] text-[#9A9DA5]">
                              <Loader2
                                className="size-3 animate-spin"
                                aria-hidden="true"
                              />
                              <span>Updating…</span>
                            </span>
                          ) : null}
                        </div>

                        <div
                          className="grid grid-cols-2 rounded-lg border border-[#2A2C31] bg-[#0E0F11] p-0.5"
                          role="radiogroup"
                          aria-label="Project visibility"
                        >
                          {(["public", "private"] as const).map((mode) => {
                            const active = visibility === mode;
                            return (
                              <button
                                key={mode}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                disabled={updatingVisibility || isPublishing}
                                onClick={() =>
                                  void handleVisibilityChange(mode)
                                }
                                className={`inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-md px-3 text-xs font-medium transition-colors duration-150 sm:min-h-[32px] ${
                                  active
                                    ? "bg-[#24262B] text-[#ECEDEF]"
                                    : "text-[#9A9DA5] hover:text-[#ECEDEF]"
                                }`}
                              >
                                {mode === "private" ? (
                                  <Lock
                                    className="size-3"
                                    strokeWidth={1.7}
                                    aria-hidden="true"
                                  />
                                ) : null}
                                <span>
                                  {mode === "public" ? "Public" : "Private"}
                                </span>
                              </button>
                            );
                          })}
                        </div>

                        <p className="text-xs leading-relaxed text-[#9A9DA5]">
                          Anyone with the link can view, including past
                          deployments. Private needs a Vercel login.
                        </p>

                        {publicWarningVisible ? (
                          <div className="flex items-start gap-2 rounded-lg border border-[#E3B341]/30 bg-[#292112] px-3 py-2 text-xs text-[#E3B341]">
                            <AlertTriangle
                              className="mt-0.5 size-3.5 shrink-0"
                              strokeWidth={1.6}
                              aria-hidden="true"
                            />
                            <span>
                              Turning protection off makes all existing
                              deployments of this project public.
                            </span>
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {/* Optional team selector only when user belongs to multiple Vercel teams */}
                    {teams.length > 1 ? (
                      <div className="space-y-1.5">
                        <label
                          htmlFor="vercel-deploy-team"
                          className="block text-xs font-medium text-[#ECEDEF]"
                        >
                          Vercel team
                        </label>
                        <select
                          id="vercel-deploy-team"
                          value={linkedTeamId ?? ""}
                          disabled={isPublishing}
                          onChange={(e) =>
                            setLinkedTeamId(e.target.value || null)
                          }
                          className="min-h-[40px] w-full rounded-lg border border-[#2A2C31] bg-[#0E0F11] px-3 text-xs text-[#ECEDEF] focus:border-[#ECEDEF]/40 focus:outline-none sm:min-h-[34px]"
                        >
                          {teams.map((team) => (
                            <option key={team.id} value={team.id}>
                              {team.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    ) : null}

                    {/* Recent deployments inline (up to 3, no accordion) */}
                    {envDeployments.length > 0 ? (
                      <div className="space-y-2">
                        <span className="block text-xs font-medium text-[#ECEDEF]">
                          Recent deployments
                        </span>
                        <div className="divide-y divide-[#2A2C31] rounded-xl border border-[#2A2C31] bg-[#0E0F11]">
                          {envDeployments.map((item, idx) => {
                            const isSelected =
                              item.id === currentDeployment?.id;
                            const isCurrent = idx === 0;
                            return (
                              <button
                                key={item.id}
                                type="button"
                                title={formatExactTimestamp(item.createdAt)}
                                onClick={() =>
                                  setSelectedIdByTarget((prev) => ({
                                    ...prev,
                                    [target]: item.id,
                                  }))
                                }
                                className={`flex min-h-[44px] w-full items-center justify-between gap-2.5 px-3.5 py-2 text-left text-xs transition-colors duration-150 sm:min-h-[38px] ${
                                  isSelected
                                    ? "bg-[#1D1F24] text-[#ECEDEF]"
                                    : "text-[#9A9DA5] hover:bg-[#17181B] hover:text-[#ECEDEF]"
                                }`}
                              >
                                <span className="flex min-w-0 items-center gap-2.5">
                                  <span
                                    className={`size-2 shrink-0 rounded-full ${rowDotColor(item)}`}
                                    aria-hidden="true"
                                  />
                                  <span className="truncate tabular-nums">
                                    {formatShortAgo(item.createdAt, nowMs)}
                                  </span>
                                </span>
                                {isCurrent ? (
                                  <span className="shrink-0 rounded-md border border-[#2A2C31] bg-[#17181B] px-1.5 py-0.5 text-[11px] text-[#ECEDEF]">
                                    Current
                                  </span>
                                ) : null}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ) : null}

                    {/* Build logs row (collapsed "Passed"; auto-opens on failure with "Ask agent to fix") */}
                    {currentDeployment ? (
                      <div className="overflow-hidden rounded-xl border border-[#2A2C31] bg-[#0E0F11]">
                        <button
                          type="button"
                          onClick={() => {
                            const next = !showLogs;
                            setShowLogs(next);
                            if (
                              next &&
                              logs.length === 0 &&
                              !currentDeployment.id.startsWith("agent-")
                            ) {
                              void pollStatus(currentDeployment.id, false);
                            }
                          }}
                          className="flex min-h-[44px] w-full items-center justify-between gap-2 px-3.5 text-xs text-[#ECEDEF] transition-colors duration-150 hover:bg-[#1D1F24] sm:min-h-[40px]"
                        >
                          <span className="inline-flex items-center gap-2">
                            <Terminal
                              className="size-3.5 text-[#9A9DA5]"
                              strokeWidth={1.6}
                              aria-hidden="true"
                            />
                            <span>Build logs</span>
                          </span>
                          <span className="inline-flex items-center gap-2">
                            <span
                              className={
                                verifiedStatus === "failed"
                                  ? "text-[#F85149]"
                                  : isPublishing
                                    ? "text-[#E3B341]"
                                    : "text-[#3FB950]"
                              }
                            >
                              {logSummaryLabel}
                            </span>
                            {showLogs ? (
                              <ChevronUp
                                className="size-3.5 text-[#9A9DA5]"
                                strokeWidth={1.6}
                                aria-hidden="true"
                              />
                            ) : (
                              <ChevronDown
                                className="size-3.5 text-[#9A9DA5]"
                                strokeWidth={1.6}
                                aria-hidden="true"
                              />
                            )}
                          </span>
                        </button>

                        {showLogs ? (
                          <div className="space-y-3 border-t border-[#2A2C31] px-3.5 py-3">
                            <div className="max-h-40 overflow-y-auto font-mono text-[11px] leading-relaxed text-[#ECEDEF]/90">
                              {logs.length > 0 ? (
                                logs.slice(-20).map((line) => (
                                  <div
                                    key={line.id}
                                    className={`whitespace-pre-wrap break-words ${
                                      line.type === "stderr" ||
                                      line.type === "error"
                                        ? "text-[#F85149]"
                                        : ""
                                    }`}
                                  >
                                    {line.text}
                                  </div>
                                ))
                              ) : (
                                <span className="font-sans text-xs text-[#9A9DA5]">
                                  {isPublishing
                                    ? "Waiting for build output…"
                                    : "No build log lines returned by Vercel"}
                                </span>
                              )}
                            </div>

                            {verifiedStatus === "failed" && onAskAgentToFix ? (
                              <button
                                type="button"
                                onClick={handleAskAgentToFix}
                                className="inline-flex min-h-[40px] w-full items-center justify-center gap-1.5 rounded-lg border border-[#F85149]/40 bg-[#2D1416] px-3 text-xs font-medium text-[#FFB4AE] transition-colors hover:bg-[#3A191C] sm:min-h-[34px]"
                              >
                                <Wrench
                                  className="size-3.5"
                                  strokeWidth={1.6}
                                  aria-hidden="true"
                                />
                                <span>Ask agent to fix</span>
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Sticky Footer Action Bar:
              Mobile (< 640px): Visit site above Redeploy, 44px touch targets, safe-area padding
              Desktop (>= 640px): Right-aligned Redeploy then Visit site */}
          {connected ? (
            <div className="shrink-0 border-t border-[#2A2C31] bg-[#17181B] px-4 pt-3 pb-[calc(12px+env(safe-area-inset-bottom))] sm:px-6 sm:py-4">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-end">
                <div className="sm:order-2">{visitSiteAction}</div>
                <div className="sm:order-1">{redeployAction}</div>
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
