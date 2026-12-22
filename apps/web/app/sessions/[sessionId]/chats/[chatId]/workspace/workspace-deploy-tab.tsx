"use client";
import { formatDeterministicTimestamp } from "@/lib/format-utc-timestamp";

import type { UIMessage } from "ai";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CloudUpload,
  Copy,
  Globe,
  Loader2,
  Lock,
  SlidersHorizontal,
  Wrench,
} from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type {
  VercelDeployGetResponse,
  VercelDeployPatchResponse,
  VercelDeployPostResponse,
} from "@/app/api/sessions/[sessionId]/vercel-deploy/route";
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

export interface WorkspaceDeployTabProps {
  sessionId: string;
  hasSandbox: boolean;
  isActive: boolean;
  messages?: UIMessage[];
  onAskAgentToFix?: (prompt: string) => void;
}

const POLL_INTERVAL_MS = 3000;
const VISIBILITY_STORAGE_PREFIX = "entry.deploy.visibility.";

function isTerminalReadyState(state: VercelReadyState): boolean {
  return state === "READY" || state === "ERROR" || state === "CANCELED";
}

function formatShortAgo(createdAt: number, nowMs: number | null): string {
  if (nowMs === null) return "—";
  const sec = Math.max(0, Math.floor((nowMs - createdAt) / 1000));
  if (sec < 45) return "Just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function formatExactTimestamp(createdAt: number): string {
  return formatDeterministicTimestamp(createdAt, { includeYear: true });
}

function formatElapsed(startMs: number, nowMs: number | null): string {
  if (nowMs === null) return "00:00";
  const sec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${String(min).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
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

function StatusPill({ status }: { status: VercelVerifiedStatus }) {
  if (status === "live") {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#3FB950]">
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
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#E3B341]">
        <Loader2
          size={11}
          strokeWidth={1.75}
          className="animate-spin"
          aria-hidden="true"
        />
        <span>Deploying</span>
      </span>
    );
  }
  if (status === "failed") {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#F85149]">
        <span
          className="size-1.5 rounded-full bg-[#F85149]"
          aria-hidden="true"
        />
        <span>Failed</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
      <Lock className="size-3" strokeWidth={1.5} aria-hidden="true" />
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
 * Compact, capability-driven Workspace Deploy tab.
 *
 * All UI controls read off `activeProvider.capabilities` (never hardcoded to
 * Vercel) so adding PXXL, Cloudflare Pages, Netlify, Railway, Fly.io, Render,
 * or AWS Amplify works without branching UI logic on provider names.
 */
export function WorkspaceDeployTab({
  sessionId,
  hasSandbox,
  isActive,
  messages = [],
  onAskAgentToFix,
}: WorkspaceDeployTabProps) {
  const [providerId, setProviderId] = useState<DeployProviderId>("vercel");
  const availableProviders = useMemo(() => listAvailableDeployProviders(), []);
  const activeProvider = getDeployProvider(providerId);
  const { capabilities } = activeProvider;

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
  const [showConfig, setShowConfig] = useState(false);
  // This tab is loaded via next/dynamic({ ssr: false }) — it has no SSR
  // hydration path, so initializing from Date.now() avoids placeholder flicker.
  const [nowMs, setNowMs] = useState<number | null>(() => Date.now());

  const capturedKeyRef = useRef<Set<string>>(new Set());
  const lastSyncedAgentDeployUrlRef = useRef<string | null>(null);
  const logViewportRef = useRef<HTMLDivElement | null>(null);

  // Sync deployments triggered by the agent in real time.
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
      setError(`Could not load ${activeProvider.label} status`);
    } finally {
      setLoadingConfig(false);
    }
  }, [activeProvider.label, sessionId]);

  useEffect(() => {
    if (isActive) {
      void loadConfig();
    }
  }, [isActive, loadConfig]);

  useEffect(() => {
    if (!isActive) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isActive]);

  useEffect(() => {
    if (logViewportRef.current) {
      logViewportRef.current.scrollTop = logViewportRef.current.scrollHeight;
    }
  }, [logs.length]);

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

  useEffect(() => {
    if (!currentDeployment) return;
    if (isTerminalReadyState(currentDeployment.readyState)) return;
    const id = window.setInterval(() => {
      void pollStatus(currentDeployment.id, false);
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [currentDeployment, pollStatus]);

  useEffect(() => {
    if (
      !isActive ||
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
  }, [isActive, currentDeployment, visibility, pollStatus]);

  useEffect(() => {
    if (
      isActive &&
      currentDeployment?.readyState === "ERROR" &&
      logs.length === 0 &&
      !currentDeployment.id.startsWith("agent-")
    ) {
      void pollStatus(currentDeployment.id, false);
    }
  }, [isActive, currentDeployment, logs.length, pollStatus]);

  const handleVisibilityChange = async (next: VercelDeploymentVisibility) => {
    if (next === visibility || updatingVisibility) return;

    const slug = sanitizeVercelProjectName(projectName || "entry-app");
    writeStoredVisibility(slug, next);

    if (next === "public" && allDeployments.length > 0) {
      setPublicWarningVisible(true);
    } else {
      setPublicWarningVisible(false);
    }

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
          data.error ||
          `Could not update visibility on ${activeProvider.label}`;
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
          ? "Site is now public"
          : "Site is private",
      );
    } catch {
      const msg = `Could not reach ${activeProvider.label}`;
      setError(msg);
      toast.error(msg);
    } finally {
      setUpdatingVisibility(false);
    }
  };

  const handleConnectProvider = async () => {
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
        toast.error(
          result.error.message || `Could not connect ${activeProvider.label}`,
        );
      }
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : `Could not connect ${activeProvider.label}`,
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
        const msg =
          data.error || `Could not start ${activeProvider.label} deployment`;
        setError(msg);
        toast.error(msg);
        return;
      }
      if (data.usedTeamId !== undefined) {
        setLinkedTeamId(data.usedTeamId);
      }
      if (data.visibilityError) {
        setError(
          `Deployed, but visibility could not be updated: ${data.visibilityError}`,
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
    window.setTimeout(() => setCopied(false), 1600);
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
      `The ${activeProvider.label} deployment for "${currentDeployment.name}" failed. Fix the build error below and verify locally:\n\n\`\`\`\n${summary.slice(0, 1800) || `Build failed on ${activeProvider.label}`}\n\`\`\``,
    );
  };

  const isPublishing = deploying || verifiedStatus === "building";
  const canVisitSite = Boolean(
    currentDeployment?.url &&
    (verifiedStatus === "live" || verifiedStatus === "private"),
  );
  const currentThumb = currentDeployment
    ? previewByDeploymentId[currentDeployment.id]
    : undefined;

  if (loadingConfig && connected === null) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-xs text-muted-foreground">
        <Loader2 size={14} strokeWidth={1.5} className="mr-2 animate-spin" />
        <span>Loading deploy status</span>
      </div>
    );
  }

  if (capabilities.requiresOAuth && connected === false) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 text-center">
        <CloudUpload
          size={20}
          strokeWidth={1.5}
          className="text-muted-foreground"
          aria-hidden="true"
        />
        <p className="mt-3 text-sm font-medium text-foreground">
          Connect {activeProvider.label}
        </p>
        <p className="mt-1 max-w-[260px] text-xs leading-relaxed text-muted-foreground">
          Publish this workspace directly with live build logs and verified
          previews.
        </p>
        <div className="mt-4 flex items-center gap-2">
          <button
            type="button"
            onClick={handleConnectProvider}
            disabled={reconnecting}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3.5 text-xs font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {reconnecting ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <CloudUpload size={13} strokeWidth={1.5} />
            )}
            <span>Connect {activeProvider.label}</span>
          </button>
          <Link
            href="/settings/accounts"
            className="inline-flex h-8 items-center rounded-lg border border-border/70 px-3 text-xs text-muted-foreground hover:text-foreground"
          >
            Settings
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto px-3.5 py-3">
      <div className="flex flex-col gap-3">
        {/* Compact header: provider + status + timestamp on left, Prod/Preview + config on right */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {availableProviders.length > 1 ? (
              <select
                aria-label="Deployment provider"
                value={providerId}
                onChange={(e) =>
                  setProviderId(e.target.value as DeployProviderId)
                }
                className="h-7 rounded-md border border-border/70 bg-card px-2 text-xs font-medium text-foreground focus:outline-none"
              >
                {availableProviders.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-xs font-medium text-foreground">
                {activeProvider.label}
              </span>
            )}
            {verifiedStatus ? <StatusPill status={verifiedStatus} /> : null}
            {currentDeployment ? (
              <span
                className="text-[11px] tabular-nums text-muted-foreground"
                title={formatExactTimestamp(currentDeployment.createdAt)}
              >
                · {formatShortAgo(currentDeployment.createdAt, nowMs)}
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-1.5">
            {capabilities.supportsPreviewDeploys ? (
              <div
                className="inline-flex items-center rounded-md border border-border/70 bg-muted/30 p-0.5"
                role="tablist"
                aria-label="Environment"
              >
                {(["production", "preview"] as const).map((env) => {
                  const selected = target === env;
                  return (
                    <button
                      key={env}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      onClick={() => setTarget(env)}
                      className={`h-6 rounded px-2 text-[11px] font-medium transition-colors duration-150 ${
                        selected
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {env === "production" ? "Prod" : "Preview"}
                    </button>
                  );
                })}
              </div>
            ) : null}

            {currentDeployment ? (
              <button
                type="button"
                onClick={() => setShowConfig((v) => !v)}
                aria-label="Project settings"
                title="Project settings"
                className={`inline-flex size-7 items-center justify-center rounded-md border transition-colors ${
                  showConfig
                    ? "border-border bg-muted text-foreground"
                    : "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                }`}
              >
                <SlidersHorizontal size={13} strokeWidth={1.5} />
              </button>
            ) : null}
          </div>
        </div>

        {/* Collapsible Project / Team configuration */}
        {showConfig && currentDeployment ? (
          <div className="grid grid-cols-1 gap-2.5 rounded-xl border border-border/70 bg-card/50 p-3 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-muted-foreground">
                Project name
              </span>
              <input
                type="text"
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
                placeholder="project-name"
                className="h-8 w-full rounded-md border border-border/70 bg-background px-2.5 font-mono text-xs text-foreground focus:border-foreground/40 focus:outline-none"
              />
            </label>
            {teams.length > 0 ? (
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">
                  Team scope
                </span>
                <select
                  value={linkedTeamId ?? ""}
                  onChange={(e) => setLinkedTeamId(e.target.value || null)}
                  className="h-8 w-full rounded-md border border-border/70 bg-background px-2 text-xs text-foreground focus:border-foreground/40 focus:outline-none"
                >
                  <option value="">Personal account</option>
                  {teams.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>
        ) : null}

        {/* Integrated Browser-Chrome Preview Stage */}
        <div className="overflow-hidden rounded-xl border border-border/70 bg-[#0E0F11]">
          {/* Sleek integrated URL bar inside the frame */}
          {activeUrl ? (
            <div className="flex items-center justify-between gap-2 border-b border-white/10 bg-[#141518] px-2.5 py-1.5">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                {visibility === "private" &&
                capabilities.supportsVisibilityToggle ? (
                  <Lock
                    size={11}
                    strokeWidth={1.5}
                    className="shrink-0 text-[#9A9DA5]"
                    aria-hidden="true"
                  />
                ) : (
                  <Globe
                    size={11}
                    strokeWidth={1.5}
                    className="shrink-0 text-[#9A9DA5]"
                    aria-hidden="true"
                  />
                )}
                <span className="min-w-0 flex-1 break-all font-mono text-[11px] leading-snug text-[#D6D9DF]">
                  {activeUrl.replace(/^https?:\/\//, "")}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  onClick={handleCopyUrl}
                  aria-label="Copy deployment URL"
                  className="inline-flex size-6 items-center justify-center rounded text-[#9A9DA5] transition-colors hover:bg-white/10 hover:text-white"
                >
                  {copied ? (
                    <Check
                      size={12}
                      strokeWidth={1.7}
                      className="text-[#3FB950]"
                    />
                  ) : (
                    <Copy size={12} strokeWidth={1.5} />
                  )}
                </button>
                {canVisitSite && currentDeployment?.url ? (
                  <a
                    href={currentDeployment.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label="Visit live site"
                    className="inline-flex size-6 items-center justify-center rounded text-[#9A9DA5] transition-colors hover:bg-white/10 hover:text-white"
                  >
                    <ArrowUpRight size={13} strokeWidth={1.5} />
                  </a>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* 16:9 Viewport: live build logs while building, failure tail on error, screenshot when live */}
          {isPublishing ? (
            <div className="flex aspect-video w-full flex-col">
              <div className="flex items-center justify-between border-b border-white/5 px-3 py-1.5 text-[11px] text-[#9A9DA5]">
                <span>
                  {deploying ? "Uploading workspace" : `Building (${target})`}
                </span>
                <span className="font-mono tabular-nums text-[#E3B341]">
                  {formatElapsed(
                    deployStartedAt ??
                      currentDeployment?.createdAt ??
                      nowMs ??
                      0,
                    nowMs,
                  )}
                </span>
              </div>
              <div
                ref={logViewportRef}
                className="flex-1 overflow-y-auto px-3 py-2 font-mono text-[11px] leading-relaxed text-[#C9CDD4]"
              >
                {logs.length === 0 ? (
                  <p className="text-[#7E838C]">
                    Waiting for {activeProvider.label} build output…
                  </p>
                ) : (
                  logs.slice(-40).map((line, i) => (
                    <div
                      key={`${line.created ?? i}-${i}`}
                      className={`break-words whitespace-pre-wrap ${
                        line.type === "stderr" || line.type === "error"
                          ? "text-[#F85149]"
                          : "text-[#C9CDD4]"
                      }`}
                    >
                      {line.text}
                    </div>
                  ))
                )}
              </div>
            </div>
          ) : verifiedStatus === "failed" ? (
            <div className="flex aspect-video w-full flex-col">
              <div className="flex items-center justify-between border-b border-white/10 px-3 py-1.5 text-[11px]">
                <span className="inline-flex items-center gap-1.5 font-medium text-[#F85149]">
                  <AlertTriangle size={12} strokeWidth={1.5} />
                  <span>Build failed</span>
                </span>
                {onAskAgentToFix ? (
                  <button
                    type="button"
                    onClick={handleAskAgentToFix}
                    className="inline-flex h-6 items-center gap-1 rounded bg-white/10 px-2 text-[11px] font-medium text-[#ECEDEF] hover:bg-white/15"
                  >
                    <Wrench size={11} strokeWidth={1.5} />
                    <span>Ask agent to fix</span>
                  </button>
                ) : null}
              </div>
              <div className="flex-1 overflow-y-auto px-3 py-2 font-mono text-[11px] leading-relaxed text-[#E6A3A0]">
                {currentDeployment?.errorMessage ? (
                  <p className="mb-1.5 font-medium text-[#F85149]">
                    {currentDeployment.errorMessage}
                  </p>
                ) : null}
                {logs.slice(-14).map((line, i) => (
                  <div
                    key={`${line.created ?? i}-${i}`}
                    className="break-words whitespace-pre-wrap"
                  >
                    {line.text}
                  </div>
                ))}
              </div>
            </div>
          ) : currentDeployment?.url &&
            (verifiedStatus === "live" || verifiedStatus === "private") ? (
            <a
              href={currentDeployment.url}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Open ${currentDeployment.url}`}
              className="block aspect-video w-full overflow-hidden bg-[#0E0F11]"
            >
              {currentThumb?.image ? (
                <Image
                  src={`data:${currentThumb.mimeType};base64,${currentThumb.image}`}
                  alt={`Preview of ${currentDeployment.name}`}
                  width={1280}
                  height={720}
                  unoptimized
                  className="h-full w-full object-cover object-top"
                />
              ) : capturingPreview ? (
                <div className="flex h-full w-full items-center justify-center gap-2 text-xs text-[#9A9DA5]">
                  <Loader2 size={13} className="animate-spin" />
                  <span>Capturing preview</span>
                </div>
              ) : (
                <div className="flex h-full w-full flex-col items-center justify-center gap-1 text-xs text-[#9A9DA5]">
                  <span>Preview unavailable</span>
                  <span className="text-[11px] text-[#6E727A]">
                    Click to open site
                  </span>
                </div>
              )}
            </a>
          ) : (
            <div className="flex aspect-video w-full flex-col items-center justify-center gap-2.5 px-4 text-center">
              <CloudUpload
                size={18}
                strokeWidth={1.5}
                className="text-[#8B9099]"
              />
              <div className="flex w-full max-w-xs items-center gap-1.5">
                <input
                  type="text"
                  value={projectName}
                  onChange={(e) => setProjectName(e.target.value)}
                  placeholder="project-name"
                  aria-label="Project name"
                  className="h-8 min-w-0 flex-1 rounded-md border border-white/15 bg-white/5 px-2.5 font-mono text-xs text-[#ECEDEF] placeholder:text-[#7E838C] focus:border-white/35 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={handleDeploy}
                  disabled={isPublishing || !hasSandbox}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-[#ECEDEF] px-3 text-xs font-medium text-[#0E0F11] hover:opacity-90 disabled:opacity-50"
                >
                  <span>Deploy</span>
                </button>
              </div>
              {teams.length > 1 ? (
                <select
                  aria-label="Team scope"
                  value={linkedTeamId ?? ""}
                  onChange={(e) => setLinkedTeamId(e.target.value || null)}
                  className="h-7 rounded border border-white/15 bg-white/5 px-2 text-[11px] text-[#C9CDD4] focus:outline-none"
                >
                  <option value="">Personal account</option>
                  {teams.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              ) : null}
            </div>
          )}
        </div>

        {/* Inline error */}
        {error ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/15 px-3 py-2 text-xs font-medium text-destructive"
          >
            <AlertTriangle
              size={14}
              strokeWidth={1.6}
              className="mt-0.5 shrink-0"
            />
            <span className="min-w-0 flex-1 break-words">{error}</span>
          </div>
        ) : null}

        {/* Single compact control bar: Visit site + Redeploy on left, Visibility on right */}
        {currentDeployment ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              {canVisitSite && currentDeployment.url ? (
                <a
                  href={currentDeployment.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-8 items-center gap-1 rounded-lg bg-foreground px-3 text-xs font-medium text-background transition-opacity hover:opacity-90"
                >
                  <span>Visit site</span>
                  <ArrowUpRight size={13} strokeWidth={1.5} />
                </a>
              ) : null}
              <button
                type="button"
                onClick={handleDeploy}
                disabled={isPublishing || !hasSandbox}
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-medium transition-colors disabled:opacity-50 ${
                  canVisitSite
                    ? "border border-border/70 bg-card text-foreground hover:bg-muted"
                    : "bg-foreground text-background hover:opacity-90"
                }`}
              >
                {isPublishing ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <CloudUpload size={12} strokeWidth={1.5} />
                )}
                <span>{isPublishing ? "Deploying" : "Redeploy"}</span>
              </button>
            </div>

            {capabilities.supportsVisibilityToggle ? (
              <div
                className="inline-flex items-center rounded-md border border-border/70 bg-muted/30 p-0.5"
                role="radiogroup"
                aria-label="Visibility"
              >
                {(["public", "private"] as const).map((mode) => {
                  const selected = visibility === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={updatingVisibility}
                      onClick={() => void handleVisibilityChange(mode)}
                      className={`h-6 rounded px-2 text-[11px] font-medium transition-colors duration-150 disabled:opacity-50 ${
                        selected
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {mode === "public" ? "Public" : "Private"}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}

        {publicWarningVisible ? (
          <p className="rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-2 text-[11px] font-medium text-amber-700 dark:text-amber-300">
            Turning protection off makes all existing deployments public.
          </p>
        ) : null}

        {/* Compact recent history (only when multiple deployments exist) */}
        {envDeployments.length > 1 ? (
          <div className="divide-y divide-border/50 rounded-lg border border-border/60">
            {envDeployments.map((dep) => {
              const isSelected = dep.id === currentDeployment?.id;
              return (
                <button
                  key={dep.id}
                  type="button"
                  onClick={() =>
                    setSelectedIdByTarget((prev) => ({
                      ...prev,
                      [target]: dep.id,
                    }))
                  }
                  className={`flex h-7 w-full items-center justify-between gap-2 px-2.5 text-left text-[11px] transition-colors ${
                    isSelected
                      ? "bg-muted/40 text-foreground"
                      : "text-muted-foreground hover:bg-muted/20 hover:text-foreground"
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <span
                      className={`size-1.5 rounded-full ${rowDotColor(dep)}`}
                      aria-hidden="true"
                    />
                    <span
                      className="tabular-nums"
                      title={formatExactTimestamp(dep.createdAt)}
                    >
                      {formatShortAgo(dep.createdAt, nowMs)}
                    </span>
                  </span>
                  {isSelected ? (
                    <span className="font-mono text-[10px] text-muted-foreground">
                      Current
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
    </div>
  );
}
