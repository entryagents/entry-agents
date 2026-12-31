"use client";

import type { ManagedFeatureAccess } from "@/lib/billing/managed-feature-access";

import {
  ArrowUpRight,
  GitPullRequest,
  MessageSquare,
  Plus,
  RefreshCw,
  Settings,
  Square,
  Wrench,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import {
  ManagedHubNotice,
  ManagedRunStatus,
} from "@/components/managed/managed-hub-ui";
import {
  canEditReviewToggle,
  canRequestReview,
  canSaveReviewSettings,
  formatManagedDuration,
} from "@/components/managed/managed-hub-model";
import { useModelOptions } from "@/hooks/use-model-options";
import { canDraftReviewFix } from "@/lib/review/fix-draft";
import {
  buildReviewChatHref,
  mergeReviewHistory,
  refreshReviewHistoryTail,
  requireReviewContinuationBoundary,
  validateLoadedReviewContinuation,
  parseReviewPrNumber,
  reviewRevisionState,
  type ReviewHistoryPage,
  type ReviewHistoryRun,
} from "@/lib/github/review-history";
import type { RepoOverviewPullRequest } from "@/lib/github/repo-overview";
import { fetcherNoStore } from "@/lib/swr";

import { useReviewDiscovery } from "./use-review-discovery";

interface RepoReviewConfigDto {
  id: string;
  repoOwner: string;
  repoName: string;
  enabled: boolean;
  autoReviewDrafts: boolean;
  triggerOnMention: boolean;
  runSandboxChecks: boolean;
  modelId: string | null;
  customRules: string | null;
  ignorePatterns: string[] | null;
  notifyEmail: boolean;
}

type PanelProps = {
  owner: string;
  repo: string;
  pullRequests: RepoOverviewPullRequest[];
  selectedPrNumber: number | null;
  onSelectPrNumber: (pr: number | null) => void;
  liveMetadataAvailable: boolean;
};

function isActiveReview(run: ReviewHistoryRun): boolean {
  return run.status === "queued" || run.status === "running";
}
function formatTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "Unknown date"
    : date.toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
}
const control =
  "min-h-10 min-w-0 rounded-lg border border-border bg-background px-3 text-sm text-foreground focus-visible:ring-2 focus-visible:ring-ring";

function ReviewSettings({
  owner,
  repo,
  config,
  onSaved,
  canEnable,
  caseAlias,
  onClose,
}: {
  owner: string;
  repo: string;
  config: RepoReviewConfigDto;
  onSaved: (c: RepoReviewConfigDto) => void;
  canEnable: boolean;
  caseAlias?: boolean;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(config);
  const [ignorePatterns, setIgnorePatterns] = useState(
    (config.ignorePatterns ?? []).join(", "),
  );
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { modelOptions, loading } = useModelOptions();

  async function save() {
    if (
      !canSaveReviewSettings(
        canEnable,
        draft.enabled,
        draft.triggerOnMention,
        saving,
      )
    )
      return;
    setSaving(true);
    setNotice(null);
    setError(null);
    try {
      const response = await fetch("/api/github/pr-reviews/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repoOwner: owner,
          repoName: repo,
          enabled: draft.enabled,
          autoReviewDrafts: draft.autoReviewDrafts,
          triggerOnMention: draft.triggerOnMention,
          runSandboxChecks: draft.runSandboxChecks,
          modelId: draft.modelId,
          customRules: draft.customRules?.trim() || null,
          ignorePatterns: ignorePatterns
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean),
          notifyEmail: draft.notifyEmail,
        }),
      });
      const result = (await response.json().catch(() => null)) as {
        config?: RepoReviewConfigDto;
        error?: string;
      } | null;
      if (!response.ok || !result?.config)
        throw new Error(result?.error ?? "Unable to save review settings.");
      setDraft(result.config);
      onSaved(result.config);
      setNotice("Review settings saved");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Unable to save review settings.",
      );
    } finally {
      setSaving(false);
    }
  }
  const toggles = [
    { field: "enabled", label: "Auto-review pull requests" },
    { field: "autoReviewDrafts", label: "Include draft PRs" },
    { field: "triggerOnMention", label: "Respond to @entry-agents" },
    { field: "notifyEmail", label: "Email review summaries" },
    {
      field: "runSandboxChecks",
      label: "Run sandbox checks (uses workspace time)",
    },
  ] as const;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="managed-dialog-body space-y-4 px-5 py-4">
        {!config.id ? (
          <p className="text-xs leading-relaxed text-muted-foreground">
            No settings saved for this repository. Installed repos may review
            non-draft PRs by default; drafts need opt-in. Former owner settings
            are not inherited.
          </p>
        ) : null}
        {caseAlias ? (
          <ManagedHubNotice title="Older configuration uses different casing">
            Paid triggers are held. Turn both triggers off to save an opt-out;
            contact support to resolve the older entry.
          </ManagedHubNotice>
        ) : null}
        {!canEnable && !caseAlias ? (
          <ManagedHubNotice title="Review triggers are restricted">
            You can turn off automatic reviews and comment triggers, then save.
            New review triggers are unavailable until access is restored.
          </ManagedHubNotice>
        ) : null}
        <fieldset disabled={saving} className="space-y-3">
          <div className="divide-y divide-border rounded-lg border">
            {toggles.map((toggle) => (
              <label
                key={toggle.field}
                htmlFor={`review-setting-${toggle.field}`}
                className="flex min-h-12 items-center justify-between gap-3 px-3 py-2 text-sm"
              >
                <span className="min-w-0">{toggle.label}</span>
                <Switch
                  id={`review-setting-${toggle.field}`}
                  checked={draft[toggle.field]}
                  disabled={
                    saving ||
                    !canEditReviewToggle(
                      canEnable,
                      toggle.field,
                      draft[toggle.field],
                    )
                  }
                  onCheckedChange={(checked) =>
                    setDraft((prev) => ({ ...prev, [toggle.field]: checked }))
                  }
                />
              </label>
            ))}
          </div>
          <label className="block space-y-1.5 text-xs">
            <span className="font-medium">Review model</span>
            <select
              className={`${control} w-full`}
              value={draft.modelId ?? ""}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  modelId: e.target.value || null,
                }))
              }
            >
              <option value="">Use account default</option>
              {draft.modelId &&
              !modelOptions.some((model) => model.id === draft.modelId) ? (
                <option value={draft.modelId}>{draft.modelId} (saved)</option>
              ) : null}
              {modelOptions.map((model) => (
                <option value={model.id} key={model.id}>
                  {model.label}
                </option>
              ))}
            </select>
            {loading ? (
              <span className="text-muted-foreground">Loading models…</span>
            ) : null}
          </label>
          <label className="block space-y-1.5 text-xs">
            <span className="font-medium">Custom review rules</span>
            <textarea
              className="w-full rounded-lg border bg-background px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-ring"
              rows={4}
              value={draft.customRules ?? ""}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, customRules: e.target.value }))
              }
              placeholder="Flag missing authorization checks, review migrations…"
            />
          </label>
          <label className="block space-y-1.5 text-xs">
            <span className="font-medium">
              Ignore path patterns (comma-separated)
            </span>
            <input
              className={`${control} w-full`}
              value={ignorePatterns}
              onChange={(e) => setIgnorePatterns(e.target.value)}
              placeholder="*.lock, dist/*, docs/*"
            />
          </label>
        </fieldset>
      </div>
      <div className="managed-dialog-footer flex flex-wrap justify-end gap-2">
        {error ? (
          <p
            role="alert"
            className="w-full break-words text-xs text-destructive"
          >
            {error}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="w-full text-xs text-muted-foreground">
            {notice}
          </p>
        ) : null}
        <Button
          variant="outline"
          className="managed-hub-action"
          onClick={onClose}
          disabled={saving}
        >
          Close
        </Button>
        <Button
          type="button"
          className="managed-hub-action"
          onClick={() => void save()}
          disabled={
            !canSaveReviewSettings(
              canEnable,
              draft.enabled,
              draft.triggerOnMention,
              saving,
            )
          }
        >
          {saving ? "Saving…" : "Save settings"}
        </Button>
      </div>
    </div>
  );
}

function ReviewRunCard({
  run,
  currentPr,
  stopping,
  onStop,
}: {
  run: ReviewHistoryRun;
  currentPr?: RepoOverviewPullRequest;
  stopping: boolean;
  onStop: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const findings = run.findings ?? [];
  const revision = reviewRevisionState(run, currentPr);
  const canFix =
    canDraftReviewFix(run) && revision !== "closed" && revision !== "stale";
  const chatHref = run.chatId ? buildReviewChatHref(run.chatId) : null;
  return (
    <article className="min-w-0 space-y-2.5 px-3 py-4 sm:px-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
            <ManagedRunStatus status={run.status} />
            <span className="text-xs text-muted-foreground">
              {formatTime(run.createdAt)}
            </span>
            <span className="text-xs text-muted-foreground">
              {run.triggerType.replaceAll("_", " ")}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
            <span>Commit {run.headSha.slice(0, 8)}</span>
            {run.verdict ? (
              <span>{run.verdict.replaceAll("_", " ")}</span>
            ) : null}
            <span>
              {findings.length} finding{findings.length === 1 ? "" : "s"}
            </span>
            {Number.isFinite(Number(run.costUsd)) ? (
              <span>Model cost ${Number(run.costUsd).toFixed(4)}</span>
            ) : null}
            {formatManagedDuration(run.durationMs) ? (
              <span>{formatManagedDuration(run.durationMs)}</span>
            ) : null}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {chatHref ? (
            <Button
              asChild
              variant="outline"
              size="sm"
              className="managed-hub-action gap-1.5"
            >
              <Link href={chatHref}>
                <MessageSquare className="size-4" strokeWidth={1.5} /> Open
                review chat
              </Link>
            </Button>
          ) : null}
          {isActiveReview(run) ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="managed-hub-action text-destructive"
              disabled={stopping}
              onClick={onStop}
            >
              <Square className="mr-1 size-3" />
              {stopping ? "Stopping…" : "Stop"}
            </Button>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {chatHref ? (
          <span>
            {run.sessionStatus === "archived"
              ? "Saved chat · archived workspace"
              : run.chatStatus
                ? `Chat: ${run.chatStatus}`
                : "Linked chat"}
          </span>
        ) : (
          <span>No linked chat available</span>
        )}
        {run.githubCommentUrl ? (
          <a
            href={run.githubCommentUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 underline"
          >
            Published on GitHub <ArrowUpRight className="size-3" />
          </a>
        ) : run.githubReviewId ? (
          <span>Published on GitHub</span>
        ) : run.status === "completed" ? (
          <span>GitHub publication unconfirmed</span>
        ) : null}
        {revision === "stale" ? (
          <span>Earlier revision</span>
        ) : revision === "closed" ? (
          <span>PR closed</span>
        ) : null}
      </div>
      {run.errorMessage ? (
        <p
          className={`break-words text-sm ${run.status === "skipped_insufficient_credits" ? "text-muted-foreground" : "text-destructive"}`}
        >
          {run.errorMessage}
        </p>
      ) : null}
      {run.summary ? (
        <p
          className={`break-words text-sm leading-relaxed text-muted-foreground ${expanded ? "" : "line-clamp-2"}`}
        >
          {run.summary}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {findings.length || run.summary ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="managed-hub-action"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? "Hide details" : "Review details"}
          </Button>
        ) : null}
        {chatHref && canFix ? (
          <Button
            asChild
            variant="outline"
            size="sm"
            className="managed-hub-action"
          >
            <Link
              href={`${chatHref}?fixPrReviewRunId=${encodeURIComponent(run.id)}`}
            >
              <Wrench className="mr-1 size-3.5" />{" "}
              {revision === "unknown" ? "Verify fix draft" : "Prepare fix"}
            </Link>
          </Button>
        ) : null}
      </div>
      {expanded && findings.length > 0 ? (
        <ul className="space-y-2">
          {findings.map((finding, index) => (
            <li
              key={`${run.id}:${index}`}
              className="space-y-2 rounded-lg border p-3"
            >
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-xs font-medium capitalize text-muted-foreground">
                  {finding.severity}
                </span>
                <span className="break-words text-sm font-medium">
                  {finding.title}
                </span>
              </div>
              {finding.file ? (
                <p className="break-all font-mono text-xs text-muted-foreground">
                  {finding.file}
                  {finding.line ? `:${finding.line}` : ""}
                </p>
              ) : null}
              <p className="break-words text-sm text-muted-foreground">
                {finding.description}
              </p>
              {finding.suggestion ? (
                <p className="break-words text-xs text-muted-foreground">
                  Suggestion: {finding.suggestion}
                </p>
              ) : null}
              {chatHref && canFix ? (
                <Link
                  className="managed-hub-action inline-flex items-center gap-1 text-xs font-medium underline"
                  href={`${chatHref}?fixPrReviewRunId=${encodeURIComponent(run.id)}&findingIndex=${index}`}
                >
                  Prepare this fix <ArrowUpRight className="size-3.5" />
                </Link>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </article>
  );
}

export function GitHubPrReviewsPanel({
  owner,
  repo,
  pullRequests,
  selectedPrNumber,
  onSelectPrNumber,
  liveMetadataAvailable,
}: PanelProps) {
  const [filterInput, setFilterInput] = useState(
    selectedPrNumber ? String(selectedPrNumber) : "",
  );
  const [manualPr, setManualPr] = useState(
    selectedPrNumber ? String(selectedPrNumber) : "",
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [requestOpen, setRequestOpen] = useState(false);
  const requestTrigger = useRef<HTMLButtonElement>(null);
  const requestReturnFocus = useRef<HTMLElement | null>(null);
  const settingsTrigger = useRef<HTMLButtonElement>(null);
  const [manualMode, setManualMode] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [triggering, setTriggering] = useState(false);
  const [stopping, setStopping] = useState<string | null>(null);
  const [pendingChatId, setPendingChatId] = useState<string | null>(null);
  const [older, setOlder] = useState<{
    key: string;
    head: ReviewHistoryPage;
    page: ReviewHistoryPage;
  } | null>(null);
  const [olderLoading, setOlderLoading] = useState(false);
  const [tailRecoveryError, setTailRecoveryError] = useState<string | null>(
    null,
  );

  useEffect(() => {
    setFilterInput(selectedPrNumber ? String(selectedPrNumber) : "");
    if (selectedPrNumber) setManualPr(String(selectedPrNumber));
  }, [selectedPrNumber]);

  const repoQuery = new URLSearchParams({ owner, repo });
  const configUrl = `/api/github/pr-reviews/config?${repoQuery}`;
  if (selectedPrNumber) repoQuery.set("pr", String(selectedPrNumber));
  const historyUrl = `/api/github/pr-reviews/runs?${repoQuery}`;

  const {
    data: history,
    error: historyError,
    isLoading,
    mutate: refreshHistory,
  } = useSWR<ReviewHistoryPage>(historyUrl, fetcherNoStore, {
    refreshInterval: (data) => (data?.runs.some(isActiveReview) ? 15000 : 0),
    refreshWhenHidden: false,
    refreshWhenOffline: false,
    revalidateOnFocus: true,
  });
  const {
    data: configData,
    error: configError,
    mutate: refreshConfig,
  } = useSWR<{
    config: RepoReviewConfigDto;
    access: ManagedFeatureAccess;
    caseAlias?: boolean;
  }>(configUrl, fetcherNoStore, {
    revalidateOnFocus: true,
  });

  const { mutate: mutateHistoryKey } = useSWRConfig();
  useReviewDiscovery({
    scope: historyUrl,
    history,
    pullRequests,
    selectedPrNumber,
    available: liveMetadataAvailable,
    refresh: () => mutateHistoryKey<ReviewHistoryPage>(historyUrl),
  });

  const historyScope = useRef<{ key: string } | null>(null);
  useLayoutEffect(() => {
    const scope = { key: historyUrl };
    historyScope.current = scope;
    setOlderLoading(false);
    setOlder(null);
    setTailRecoveryError(null);
    return () => {
      if (historyScope.current === scope) historyScope.current = null;
    };
  }, [historyUrl]);

  const earlier = older?.key === historyUrl ? older : null;
  const seamChanged = Boolean(
    earlier && history && earlier.head.nextCursor !== history.nextCursor,
  );
  // Until the tail is verified against the new head, retain the last coherent
  // window rather than showing a hole between its old and new boundaries.
  const visibleHead = seamChanged ? earlier?.head : history;
  const runs = useMemo(
    () => mergeReviewHistory(earlier?.page.runs ?? [], visibleHead?.runs ?? []),
    [earlier, visibleHead],
  );
  const nextCursor = earlier
    ? earlier.page.nextCursor
    : (history?.nextCursor ?? null);

  useEffect(() => {
    if (
      !earlier ||
      !history ||
      !seamChanged ||
      olderLoading ||
      tailRecoveryError
    )
      return;
    const scope = historyScope.current;
    if (!scope) return;
    setOlderLoading(true);
    void refreshReviewHistoryTail(history, earlier.page, (cursor) => {
      if (historyScope.current !== scope)
        throw new Error("Review history scope changed.");
      return fetcherNoStore<ReviewHistoryPage>(
        `${historyUrl}&cursor=${encodeURIComponent(cursor)}`,
      );
    })
      .then((page) => {
        if (historyScope.current === scope)
          setOlder({ key: historyUrl, head: history, page });
      })
      .catch(() => {
        if (historyScope.current === scope)
          setTailRecoveryError(
            "Loaded reviews could not refresh. Showing the last complete list.",
          );
      })
      .finally(() => {
        if (historyScope.current === scope) setOlderLoading(false);
      });
  }, [
    earlier,
    history,
    historyUrl,
    seamChanged,
    olderLoading,
    tailRecoveryError,
  ]);

  const groups = useMemo(() => {
    const map = new Map<number, ReviewHistoryRun[]>();
    for (const run of runs) {
      const group = map.get(run.prNumber) ?? [];
      group.push(run);
      map.set(run.prNumber, group);
    }
    return [...map.entries()];
  }, [runs]);
  const openPrs = pullRequests.filter(
    (pr) => pr.state === "open" || pr.state === "draft",
  );
  const manualNumber = parseReviewPrNumber(manualPr);
  const currentManualPr = pullRequests.find((pr) => pr.number === manualNumber);
  const canStart = canRequestReview({
    allowed: configData?.access.allowed === true,
    prNumber: manualNumber,
    triggering,
    prState: currentManualPr?.state,
    hasActiveRun: [...runs, ...(history?.runs ?? [])].some(
      (run) => run.prNumber === manualNumber && isActiveReview(run),
    ),
  });

  const openRequest = () => {
    if (!configData?.access.allowed) return;
    requestReturnFocus.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : requestTrigger.current;
    setManualMode(
      openPrs.length === 0 ||
        Boolean(
          manualPr && !openPrs.some((pr) => String(pr.number) === manualPr),
        ),
    );
    setActionError(null);
    setRequestOpen(true);
  };
  const refreshReviews = () => {
    setTailRecoveryError(null);
    void refreshHistory();
    void refreshConfig();
  };

  async function loadOlder() {
    if (!nextCursor || olderLoading || seamChanged || !history) return;
    const scope = historyScope.current;
    if (!scope) return;
    setOlderLoading(true);
    setActionError(null);
    try {
      const boundary = requireReviewContinuationBoundary(
        nextCursor,
        runs,
        earlier ? undefined : history,
      );
      const query = new URLSearchParams(repoQuery);
      query.set("cursor", nextCursor);
      const page = await fetcherNoStore<ReviewHistoryPage>(
        `/api/github/pr-reviews/runs?${query}`,
      );
      validateLoadedReviewContinuation(page, boundary, runs);
      if (historyScope.current === scope)
        setOlder((previous) => ({
          key: historyUrl,
          head: history,
          page: {
            runs: mergeReviewHistory(
              previous?.key === historyUrl ? previous.page.runs : [],
              page.runs,
            ),
            nextCursor: page.nextCursor,
          },
        }));
    } catch (err) {
      if (historyScope.current === scope)
        setActionError(
          err instanceof Error ? err.message : "Unable to load older reviews.",
        );
    } finally {
      if (historyScope.current === scope) setOlderLoading(false);
    }
  }

  async function startReview() {
    if (!canStart || !manualNumber) return;
    setTriggering(true);
    setActionError(null);
    setMessage(null);
    setPendingChatId(null);
    try {
      const pr = currentManualPr;
      const response = await fetch("/api/github/pr-reviews/trigger", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repoOwner: owner,
          repoName: repo,
          prNumber: manualNumber,
          prTitle: pr?.title ?? null,
          prUrl: pr?.htmlUrl ?? null,
          headSha: pr?.headSha,
          headBranch: pr?.headBranch ?? null,
          baseBranch: pr?.baseBranch ?? null,
        }),
      });
      const result = (await response.json().catch(() => null)) as {
        chatId?: string;
        error?: string;
        code?: string;
      } | null;
      if (
        (response.status === 409 &&
          result?.code === "REVIEW_ALREADY_RUNNING") ||
        (response.status === 503 && result?.code === "REVIEW_START_UNCONFIRMED")
      ) {
        setPendingChatId(result.chatId ?? null);
        setMessage(result.error ?? "A review already exists for this commit.");
        onSelectPrNumber(manualNumber);
        await refreshHistory();
        return;
      }
      if (!response.ok)
        throw new Error(result?.error ?? "Could not start the review.");
      setPendingChatId(result?.chatId ?? null);
      setMessage(`Review requested for PR #${manualNumber}`);
      setRequestOpen(false);
      onSelectPrNumber(manualNumber);
      await refreshHistory();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Could not start the review.",
      );
    } finally {
      setTriggering(false);
    }
  }
  async function stopReview(run: ReviewHistoryRun) {
    setStopping(run.id);
    setActionError(null);
    try {
      const response = await fetch(
        `/api/github/pr-reviews/${encodeURIComponent(run.id)}/stop`,
        { method: "POST" },
      );
      if (!response.ok) {
        const result = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(result?.error ?? "Unable to stop the review.");
      }
      // Update the current page immediately; refresh older pages on demand.
      setOlder(null);
      await refreshHistory();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Unable to stop the review.",
      );
    } finally {
      setStopping(null);
    }
  }

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
        <div className="min-w-0 space-y-1">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            PR reviews{selectedPrNumber ? ` · #${selectedPrNumber}` : ""}
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            className="managed-hub-action px-2 sm:px-3"
            data-icon-button
            onClick={refreshReviews}
            aria-label="Refresh reviews"
            title="Refresh reviews"
          >
            <RefreshCw className="size-4" strokeWidth={1.5} />
            <span className="hidden sm:inline">Refresh</span>
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="managed-hub-action px-2 sm:px-3"
            data-icon-button
            ref={settingsTrigger}
            aria-label="Review settings"
            title="Review settings"
            onClick={() => setSettingsOpen(true)}
          >
            <Settings className="size-4" strokeWidth={1.5} />{" "}
            <span className="hidden sm:inline">Settings</span>
          </Button>
          <Button
            size="sm"
            className="managed-hub-action"
            disabled={!configData?.access.allowed}
            ref={requestTrigger}
            onClick={openRequest}
          >
            <Plus className="size-4" strokeWidth={1.5} /> Request review
          </Button>
        </div>
      </header>

      {configData && !configData.access.allowed ? (
        <ManagedHubNotice
          title={
            configData.access.code === "PLAN_UPGRADE_REQUIRED"
              ? "Review requests are limited to paid plans"
              : "Review access is unavailable"
          }
          action={
            configData.access.code === "PLAN_UPGRADE_REQUIRED" ? (
              <Button asChild variant="outline" className="managed-hub-action">
                <Link href="/pricing">View plans</Link>
              </Button>
            ) : (
              <Button
                variant="outline"
                className="managed-hub-action"
                onClick={refreshReviews}
              >
                Retry
              </Button>
            )
          }
        >
          {configData.access.reason}
        </ManagedHubNotice>
      ) : configError ? (
        <ManagedHubNotice
          error
          title="Review access could not refresh"
          action={
            <Button
              variant="outline"
              className="managed-hub-action"
              onClick={refreshReviews}
            >
              Retry
            </Button>
          }
        >
          Existing review chats and findings remain available.
        </ManagedHubNotice>
      ) : null}
      {!liveMetadataAvailable ? (
        <ManagedHubNotice title="Live GitHub data unavailable">
          Saved review chats are still accessible. New reviews and fix drafts
          verify GitHub access before proceeding.
        </ManagedHubNotice>
      ) : null}
      {actionError && !requestOpen ? (
        <ManagedHubNotice error title="Review action could not complete">
          {actionError}
        </ManagedHubNotice>
      ) : null}
      {message ? (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 rounded-lg border p-3 text-sm"
        >
          {message}
          {pendingChatId ? (
            <Link
              className="font-medium underline"
              href={buildReviewChatHref(pendingChatId)}
            >
              Open review chat
            </Link>
          ) : null}
        </div>
      ) : null}

      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogContent
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            settingsTrigger.current?.focus();
          }}
          className="managed-dialog flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden rounded-xl p-0 sm:max-w-xl"
        >
          <DialogHeader className="shrink-0 border-b border-border px-5 py-4 pr-12 text-left">
            <DialogTitle>Repository review settings</DialogTitle>
            <DialogDescription>Triggers, checks and model.</DialogDescription>
          </DialogHeader>
          {configData?.config ? (
            <ReviewSettings
              owner={owner}
              repo={repo}
              config={configData.config}
              canEnable={configData.access.allowed && !configData.caseAlias}
              caseAlias={configData.caseAlias}
              onClose={() => setSettingsOpen(false)}
              onSaved={(config) =>
                void refreshConfig({ ...configData, config })
              }
            />
          ) : (
            <div className="managed-dialog-body p-5">
              <ManagedHubNotice
                error={Boolean(configError)}
                title={
                  configError ? "Settings unavailable" : "Loading settings…"
                }
                action={
                  configError ? (
                    <Button
                      variant="outline"
                      className="managed-hub-action"
                      onClick={() => void refreshConfig()}
                    >
                      Retry
                    </Button>
                  ) : undefined
                }
              />
            </div>
          )}
        </DialogContent>
      </Dialog>

      <div className="min-w-0">
        <section aria-label="Review history" className="min-w-0 space-y-3">
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              const number = parseReviewPrNumber(filterInput);
              if (filterInput.trim() && !number) {
                setActionError("Enter a valid PR number.");
                return;
              }
              setActionError(null);
              onSelectPrNumber(number);
            }}
          >
            <label className="min-w-0 flex-1 space-y-1 text-xs font-medium">
              Filter by PR number
              <input
                className={`${control} w-full`}
                inputMode="numeric"
                placeholder="All pull requests"
                value={filterInput}
                onChange={(e) => setFilterInput(e.target.value)}
              />
            </label>
            <Button
              type="submit"
              variant="outline"
              className="managed-hub-action min-h-10"
            >
              Filter
            </Button>
            {selectedPrNumber ? (
              <Button
                type="button"
                variant="ghost"
                className="managed-hub-action min-h-10"
                onClick={() => {
                  setFilterInput("");
                  onSelectPrNumber(null);
                }}
              >
                All PRs
              </Button>
            ) : null}
          </form>
          {seamChanged ? (
            <p role="status" className="text-sm text-muted-foreground">
              {tailRecoveryError ?? "Refreshing loaded reviews…"}
              {tailRecoveryError ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setTailRecoveryError(null)}
                >
                  Retry
                </Button>
              ) : null}
            </p>
          ) : null}
          {historyError ? (
            <ManagedHubNotice
              error
              title={
                runs.length
                  ? "Review history could not refresh"
                  : "Review history unavailable"
              }
              action={
                <Button
                  variant="outline"
                  className="managed-hub-action"
                  onClick={() => void refreshHistory()}
                >
                  Retry
                </Button>
              }
            >
              {runs.length
                ? "Showing the last loaded reviews."
                : "No history is shown until the request succeeds."}
            </ManagedHubNotice>
          ) : null}
          {isLoading && !runs.length ? (
            <p
              role="status"
              className="rounded-lg border p-5 text-sm text-muted-foreground"
            >
              Loading review history…
            </p>
          ) : !runs.length && !historyError ? (
            <div className="space-y-2 rounded-xl border p-6 text-center">
              <GitPullRequest
                className="mx-auto size-6 text-muted-foreground"
                strokeWidth={1.5}
              />
              <p className="font-medium">
                {selectedPrNumber
                  ? `No review runs for PR #${selectedPrNumber}`
                  : "No reviews recorded yet"}
              </p>
              {configData?.access.allowed ? (
                <p className="text-sm text-muted-foreground">
                  Open and draft PRs are supported.
                </p>
              ) : null}
              {configData?.access.allowed ? (
                <Button
                  className="managed-hub-action"
                  size="sm"
                  onClick={openRequest}
                >
                  Request review
                </Button>
              ) : null}
            </div>
          ) : (
            groups.map(([number, group]) => (
              <section
                key={number}
                className="overflow-hidden rounded-xl border"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/30 p-3 sm:px-4">
                  <div className="min-w-0 space-y-1">
                    <span className="text-xs text-muted-foreground">
                      {group[0]?.headSha === "issue" ? "Issue" : "PR"} #{number}
                    </span>
                    <h2 className="break-words text-sm font-medium">
                      {group[0]?.prTitle ??
                        `${group[0]?.headSha === "issue" ? "Issue" : "Pull request"} #${number}`}
                    </h2>
                  </div>
                  {!selectedPrNumber ? (
                    <button
                      type="button"
                      onClick={() => onSelectPrNumber(number)}
                      aria-label={`View all reviews for ${group[0]?.headSha === "issue" ? "issue" : "PR"} #${number}`}
                      className="managed-hub-action inline-flex items-center text-xs font-medium underline underline-offset-4"
                    >
                      View all reviews
                    </button>
                  ) : null}
                </div>
                <div className="divide-y">
                  {group.map((run) => (
                    <ReviewRunCard
                      key={run.id}
                      run={run}
                      currentPr={pullRequests.find(
                        (pr) => pr.number === run.prNumber,
                      )}
                      stopping={stopping === run.id}
                      onStop={() => void stopReview(run)}
                    />
                  ))}
                </div>
              </section>
            ))
          )}
          {nextCursor ? (
            <Button
              variant="outline"
              className="w-full"
              disabled={olderLoading || seamChanged}
              onClick={() => void loadOlder()}
            >
              {olderLoading ? "Loading…" : "Load older reviews"}
            </Button>
          ) : runs.length ? (
            <p className="text-center text-xs text-muted-foreground">
              All {runs.length} loaded review runs
            </p>
          ) : null}
        </section>
      </div>

      <Dialog
        open={requestOpen}
        onOpenChange={(open) => {
          if (!triggering) setRequestOpen(open);
        }}
      >
        <DialogContent
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const target = requestReturnFocus.current;
            if (target?.isConnected) target.focus();
            else requestTrigger.current?.focus();
          }}
          className="managed-dialog flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden rounded-xl p-0 sm:max-w-md"
        >
          <DialogHeader className="shrink-0 border-b border-border px-5 py-4 pr-12 text-left">
            <DialogTitle>Request a review</DialogTitle>
            <DialogDescription>
              Reviews use model credits; optional sandbox checks also use
              workspace time.
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex min-h-0 flex-1 flex-col"
            onSubmit={(event) => {
              event.preventDefault();
              void startReview();
            }}
          >
            <div className="managed-dialog-body space-y-4 px-5 py-4">
              {configData?.access.allowed !== true ? (
                <ManagedHubNotice title="Review access is unavailable">
                  {configData && !configData.access.allowed
                    ? configData.access.reason
                    : "Refresh to verify your access before requesting a review."}
                </ManagedHubNotice>
              ) : null}
              {manualMode || openPrs.length === 0 ? (
                <label className="block space-y-1.5 text-sm font-medium">
                  Pull request number
                  <input
                    className={`${control} w-full`}
                    inputMode="numeric"
                    value={manualPr}
                    onChange={(e) => setManualPr(e.target.value)}
                    placeholder="e.g. 600"
                    disabled={triggering}
                  />
                </label>
              ) : (
                <label className="block space-y-1.5 text-sm font-medium">
                  Pull request
                  <select
                    className={`${control} w-full`}
                    value={
                      openPrs.some((pr) => String(pr.number) === manualPr)
                        ? manualPr
                        : ""
                    }
                    onChange={(e) => setManualPr(e.target.value)}
                    disabled={triggering}
                  >
                    <option value="">Select an open or draft PR</option>
                    {openPrs.map((pr) => (
                      <option value={String(pr.number)} key={pr.number}>
                        #{pr.number} · {pr.title}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {openPrs.length > 0 ? (
                <button
                  type="button"
                  className="managed-hub-action text-xs font-medium text-muted-foreground underline underline-offset-4 hover:text-foreground"
                  disabled={triggering}
                  onClick={() => setManualMode((prev) => !prev)}
                >
                  {manualMode
                    ? "Choose from open pull requests"
                    : "Enter a PR number instead"}
                </button>
              ) : null}
              {currentManualPr?.state === "draft" &&
              !configData?.config.autoReviewDrafts ? (
                <p className="text-xs text-muted-foreground">
                  Draft reviews are not automatic with the current settings. You
                  can request one explicitly.
                </p>
              ) : null}
              {currentManualPr?.state === "closed" ||
              currentManualPr?.state === "merged" ? (
                <p className="text-xs text-muted-foreground">
                  This PR is closed. Its previous review chats remain available.
                </p>
              ) : null}
              {manualNumber &&
              runs.some(
                (run) => run.prNumber === manualNumber && isActiveReview(run),
              ) ? (
                <p className="text-xs text-muted-foreground">
                  A review is already running for this pull request.
                </p>
              ) : null}
              {actionError ? (
                <ManagedHubNotice error title="Could not request review">
                  {actionError}
                </ManagedHubNotice>
              ) : null}
              <p className="text-xs leading-relaxed text-muted-foreground">
                Or mention <code>@entry-agents</code> in an authorized GitHub PR
                comment.
              </p>
            </div>
            <div className="managed-dialog-footer flex flex-wrap justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                className="managed-hub-action"
                onClick={() => setRequestOpen(false)}
                disabled={triggering}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                className="managed-hub-action"
                disabled={!canStart}
              >
                {triggering
                  ? "Starting…"
                  : manualNumber
                    ? `Review PR #${manualNumber}`
                    : "Request review"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
