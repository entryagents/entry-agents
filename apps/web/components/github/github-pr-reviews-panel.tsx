"use client";

import type { ManagedFeatureAccess } from "@/lib/billing/managed-feature-access";

import {
  ArrowUpRight,
  GitPullRequest,
  MessageSquare,
  RefreshCw,
  Settings,
  Square,
  Wrench,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import useSWR from "swr";
import { Button } from "@/components/ui/button";
import { useModelOptions } from "@/hooks/use-model-options";
import { canDraftReviewFix } from "@/lib/review/fix-draft";
import {
  buildReviewChatHref,
  mergeReviewHistory,
  parseReviewPrNumber,
  reviewRevisionState,
  type ReviewHistoryPage,
  type ReviewHistoryRun,
} from "@/lib/github/review-history";
import type { RepoOverviewPullRequest } from "@/lib/github/repo-overview";
import { fetcherNoStore } from "@/lib/swr";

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
function statusTone(status: string): string {
  if (status === "completed") return "text-emerald-700 dark:text-emerald-400";
  if (status === "failed" || status === "skipped_insufficient_credits")
    return "text-destructive";
  if (status === "queued" || status === "running")
    return "text-amber-700 dark:text-amber-400";
  return "text-muted-foreground";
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
  "h-10 min-w-0 rounded-lg border border-border bg-background px-3 text-sm text-foreground focus-visible:ring-2 focus-visible:ring-ring";

function ReviewSettings({
  owner,
  repo,
  config,
  onSaved,
  canEnable,
}: {
  owner: string;
  repo: string;
  config: RepoReviewConfigDto;
  onSaved: (c: RepoReviewConfigDto) => void;
  canEnable: boolean;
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
    <div className="space-y-4">
      {!config.id ? (
        <p className="text-xs leading-relaxed text-muted-foreground">
          No personal settings saved. Installed repositories may use automatic
          installation defaults. Save explicit settings to choose repository
          behavior.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="text-sm text-muted-foreground">
          {notice}
        </p>
      ) : null}
      <fieldset disabled={saving} className="space-y-3">
        <div className="grid gap-2 sm:grid-cols-2">
          {toggles.map((toggle) => (
            <label
              key={toggle.field}
              className="flex min-h-10 items-center gap-2 rounded-lg border p-2.5 text-xs"
            >
              <input
                type="checkbox"
                checked={draft[toggle.field]}
                disabled={
                  !canEnable &&
                  (toggle.field === "enabled" ||
                    toggle.field === "triggerOnMention") &&
                  !draft[toggle.field]
                }
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    [toggle.field]: e.target.checked,
                  }))
                }
                className="size-4 shrink-0 accent-foreground"
              />
              <span>{toggle.label}</span>
            </label>
          ))}
        </div>
        <label className="block space-y-1.5 text-xs">
          <span className="font-medium">Review model</span>
          <select
            className={`${control} w-full`}
            value={draft.modelId ?? ""}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, modelId: e.target.value || null }))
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
        <Button
          type="button"
          onClick={() => void save()}
          disabled={
            saving || (!canEnable && (draft.enabled || draft.triggerOnMention))
          }
        >
          {saving ? "Saving…" : "Save settings"}
        </Button>
      </fieldset>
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
    <article className="min-w-0 space-y-3 p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
            <span
              className={`font-medium capitalize ${statusTone(run.status)}`}
            >
              {run.status.replaceAll("_", " ")}
            </span>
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
            {run.durationMs !== null ? (
              <span>{Math.round(run.durationMs / 60000)} min</span>
            ) : null}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {chatHref ? (
            <Button asChild size="sm" className="min-h-9 gap-1.5">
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
        <p className="break-words text-sm text-destructive">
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
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? "Hide details" : "Review details"}
          </Button>
        ) : null}
        {chatHref && canFix ? (
          <Button asChild variant="outline" size="sm">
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
                  className="inline-flex min-h-8 items-center gap-1 text-xs font-medium underline"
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
  const [message, setMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [triggering, setTriggering] = useState(false);
  const [stopping, setStopping] = useState<string | null>(null);
  const [pendingChatId, setPendingChatId] = useState<string | null>(null);
  const [older, setOlder] = useState<{
    key: string;
    page: ReviewHistoryPage;
  } | null>(null);
  const [olderLoading, setOlderLoading] = useState(false);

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
    revalidateOnFocus: true,
  });
  const {
    data: configData,
    error: configError,
    mutate: refreshConfig,
  } = useSWR<{ config: RepoReviewConfigDto; access: ManagedFeatureAccess }>(
    configUrl,
    fetcherNoStore,
    {
      revalidateOnFocus: true,
    },
  );

  const currentHistoryKey = useRef(historyUrl);
  useEffect(() => {
    currentHistoryKey.current = historyUrl;
    setOlderLoading(false);
    setOlder(null);
  }, [historyUrl]);

  const earlier = older?.key === historyUrl ? older.page : null;
  const runs = useMemo(
    () => mergeReviewHistory(earlier?.runs ?? [], history?.runs ?? []),
    [earlier, history],
  );
  const nextCursor = earlier
    ? earlier.nextCursor
    : (history?.nextCursor ?? null);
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
  const canStart = Boolean(
    configData?.access.allowed &&
    manualNumber &&
    !triggering &&
    (!currentManualPr ||
      currentManualPr.state === "open" ||
      currentManualPr.state === "draft") &&
    !runs.some((run) => run.prNumber === manualNumber && isActiveReview(run)),
  );

  async function loadOlder() {
    if (!nextCursor || olderLoading) return;
    setOlderLoading(true);
    setActionError(null);
    try {
      const query = new URLSearchParams(repoQuery);
      query.set("cursor", nextCursor);
      const page = await fetcherNoStore<ReviewHistoryPage>(
        `/api/github/pr-reviews/runs?${query}`,
      );
      if (currentHistoryKey.current === historyUrl)
        setOlder((previous) => ({
          key: historyUrl,
          page: {
            runs: mergeReviewHistory(
              previous?.key === historyUrl ? previous.page.runs : [],
              page.runs,
            ),
            nextCursor: page.nextCursor,
          },
        }));
    } catch (err) {
      if (currentHistoryKey.current === historyUrl)
        setActionError(
          err instanceof Error ? err.message : "Unable to load older reviews.",
        );
    } finally {
      if (currentHistoryKey.current === historyUrl) setOlderLoading(false);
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
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-xl font-medium text-foreground">
            PR reviews{selectedPrNumber ? ` · #${selectedPrNumber}` : ""}
          </h1>
          <p className="max-w-lg text-sm text-muted-foreground">
            Open the actual review chat for the complete agent conversation.
            Archived workspaces remain in history.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setOlder(null);
              void refreshHistory();
            }}
          >
            <RefreshCw className="mr-1.5 size-4" /> Refresh
          </Button>
          <Button
            variant="outline"
            size="sm"
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen((prev) => !prev)}
          >
            <Settings className="mr-1.5 size-4" /> Settings
          </Button>
        </div>
      </header>

      {configData && !configData.access.allowed ? (
        <div
          role="status"
          className="rounded-lg border bg-muted/20 p-3 text-sm text-muted-foreground"
        >
          {configData.access.reason}{" "}
          {configData.access.code === "PLAN_UPGRADE_REQUIRED" ? (
            <Link className="font-medium underline" href="/pricing">
              View plans
            </Link>
          ) : null}
        </div>
      ) : null}
      {!liveMetadataAvailable ? (
        <div
          role="status"
          className="rounded-lg border bg-muted/20 p-3 text-sm text-muted-foreground"
        >
          Live GitHub metadata is temporarily unavailable. Saved review chats
          are still accessible; new reviews and fix drafts verify GitHub access
          before proceeding.
        </div>
      ) : null}
      {actionError ? (
        <p
          role="alert"
          className="rounded-lg border border-destructive/30 p-3 text-sm text-destructive"
        >
          {actionError}
        </p>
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

      {settingsOpen ? (
        <section aria-label="Review settings" className="rounded-lg border p-4">
          <h2 className="mb-3 font-medium">Repository review settings</h2>
          {configData?.config ? (
            <ReviewSettings
              owner={owner}
              repo={repo}
              config={configData.config}
              canEnable={configData.access.allowed}
              onSaved={(config) =>
                void refreshConfig({ ...configData, config })
              }
            />
          ) : (
            <p
              role={configError ? "alert" : "status"}
              className="text-sm text-muted-foreground"
            >
              {configError
                ? "Settings unavailable. Refresh to retry."
                : "Loading settings…"}
            </p>
          )}
        </section>
      ) : null}

      <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(240px,280px)]">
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
            <Button type="submit" variant="outline" className="min-h-10">
              Filter
            </Button>
            {selectedPrNumber ? (
              <Button
                type="button"
                variant="ghost"
                className="min-h-10"
                onClick={() => {
                  setFilterInput("");
                  onSelectPrNumber(null);
                }}
              >
                All PRs
              </Button>
            ) : null}
          </form>
          {historyError ? (
            <p
              role="alert"
              className="rounded-lg border border-destructive/30 p-3 text-sm text-destructive"
            >
              Review history could not refresh.{" "}
              {runs.length
                ? "Showing the last loaded reviews."
                : "Try refreshing."}
            </p>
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
              <p className="text-sm text-muted-foreground">
                You can request a review for an open PR. Automatic draft reviews
                require the draft setting to be enabled.
              </p>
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
                      className="text-xs underline"
                    >
                      All reviews for this{" "}
                      {group[0]?.headSha === "issue" ? "issue" : "PR"}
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
              disabled={olderLoading}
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

        <aside
          aria-label="Request review"
          className="order-first space-y-3 rounded-xl border p-4 lg:order-last"
        >
          <h2 className="font-medium">Request a review</h2>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Reviews use your model credits. Optional sandbox checks also use
            workspace time.
          </p>
          <label className="block space-y-1 text-xs font-medium">
            Pull request number
            <input
              className={`${control} w-full`}
              inputMode="numeric"
              value={manualPr}
              onChange={(e) => setManualPr(e.target.value)}
              placeholder="e.g. 600"
            />
          </label>
          {openPrs.length > 0 ? (
            <label className="block space-y-1 text-xs font-medium">
              Choose open or draft PR
              <select
                className={`${control} w-full`}
                value={
                  openPrs.some((pr) => String(pr.number) === manualPr)
                    ? manualPr
                    : ""
                }
                onChange={(e) => setManualPr(e.target.value)}
              >
                <option value="">Select PR</option>
                {openPrs.map((pr) => (
                  <option value={String(pr.number)} key={pr.number}>
                    #{pr.number} · {pr.title}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {currentManualPr?.state === "draft" &&
          !configData?.config.autoReviewDrafts ? (
            <p className="text-xs text-muted-foreground">
              Draft reviews are not automatic with the current settings. You can
              request one explicitly.
            </p>
          ) : null}
          {currentManualPr?.state === "closed" ||
          currentManualPr?.state === "merged" ? (
            <p className="text-xs text-muted-foreground">
              This PR is closed. Its previous review chats remain available.
            </p>
          ) : null}
          <Button
            className="min-h-10 w-full"
            disabled={!canStart}
            onClick={() => void startReview()}
          >
            {triggering
              ? "Starting…"
              : manualNumber
                ? `Review PR #${manualNumber}`
                : "Review PR"}
          </Button>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Or mention <code>@entry-agents</code> in an authorized GitHub PR
            comment.
          </p>
        </aside>
      </div>
    </div>
  );
}
