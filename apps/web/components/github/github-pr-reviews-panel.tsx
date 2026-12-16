"use client";

import {
  ArrowUpRight,
  Bot,
  ChevronDown,
  ChevronRight,
  Play,
  RefreshCw,
  Save,
  ShieldCheck,
  Square,
  Wrench,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import type { RepoOverviewPullRequest } from "@/lib/github/repo-overview";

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

interface PrReviewFindingDto {
  severity: "critical" | "high" | "medium" | "low" | "nit";
  title: string;
  file?: string;
  line?: number;
  description: string;
  suggestion?: string;
}

interface PrReviewRunDto {
  id: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  prTitle: string | null;
  prUrl: string | null;
  headSha: string;
  headBranch: string | null;
  baseBranch: string | null;
  triggerType: string;
  status: string;
  chatId: string | null;
  sessionId: string | null;
  summary: string | null;
  findings: PrReviewFindingDto[] | null;
  errorMessage: string | null;
  fixTriggeredAt: string | null;
  verdict: "approve" | "comment" | "request_changes" | null;
  githubCommentUrl: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

type GitHubPrReviewsPanelProps = {
  owner: string;
  repo: string;
  pullRequests: RepoOverviewPullRequest[];
};

function severityTone(sev: PrReviewFindingDto["severity"]): string {
  switch (sev) {
    case "critical":
    case "high":
      return "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400";
    case "medium":
      return "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400";
    default:
      return "border-border bg-muted/60 text-muted-foreground";
  }
}

function statusTone(status: string): string {
  if (status === "completed") {
    return "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400";
  }
  if (status === "running" || status === "queued") {
    return "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400";
  }
  if (status === "failed") {
    return "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400";
  }
  return "border-border bg-muted/60 text-muted-foreground";
}

export function GitHubPrReviewsPanel({
  owner,
  repo,
  pullRequests,
}: GitHubPrReviewsPanelProps) {
  const [config, setConfig] = useState<RepoReviewConfigDto>({
    id: "",
    repoOwner: owner,
    repoName: repo,
    enabled: false,
    autoReviewDrafts: false,
    triggerOnMention: true,
    runSandboxChecks: false,
    modelId: null,
    customRules: null,
    ignorePatterns: null,
    notifyEmail: true,
  });
  const [ignorePatternsText, setIgnorePatternsText] = useState("");
  const [runs, setRuns] = useState<PrReviewRunDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [triggeringPr, setTriggeringPr] = useState<number | null>(null);
  const [stoppingRunId, setStoppingRunId] = useState<string | null>(null);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  const [selectedPrNumber, setSelectedPrNumber] = useState<string>("");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const openPrs = pullRequests.filter(
    (pr) => pr.state === "open" || pr.state === "draft",
  );

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const q = new URLSearchParams({ owner, repo }).toString();
      const [cfgRes, runsRes] = await Promise.all([
        fetch(`/api/github/pr-reviews/config?${q}`, { cache: "no-store" }),
        fetch(`/api/github/pr-reviews/runs?${q}`, { cache: "no-store" }),
      ]);
      if (cfgRes.ok) {
        const cfgJson = (await cfgRes.json()) as {
          config: RepoReviewConfigDto;
        };
        if (cfgJson.config) {
          setConfig(cfgJson.config);
          setIgnorePatternsText(
            (cfgJson.config.ignorePatterns ?? []).join(", "),
          );
        }
      }
      if (runsRes.ok) {
        const runsJson = (await runsRes.json()) as { runs: PrReviewRunDto[] };
        setRuns(runsJson.runs ?? []);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load PR review data",
      );
    } finally {
      setLoading(false);
    }
  }, [owner, repo]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSaveConfig = useCallback(async () => {
    setSaving(true);
    setMessage(null);
    setError(null);
    try {
      const ignorePatterns = ignorePatternsText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await fetch("/api/github/pr-reviews/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repoOwner: owner,
          repoName: repo,
          enabled: config.enabled,
          autoReviewDrafts: config.autoReviewDrafts,
          triggerOnMention: config.triggerOnMention,
          runSandboxChecks: config.runSandboxChecks,
          customRules: config.customRules?.trim() || null,
          ignorePatterns: ignorePatterns.length > 0 ? ignorePatterns : null,
          notifyEmail: config.notifyEmail,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        config?: RepoReviewConfigDto;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error ?? `HTTP ${res.status}`);
      }
      if (json.config) setConfig(json.config);
      setMessage("PR review settings saved.");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to save configuration",
      );
    } finally {
      setSaving(false);
    }
  }, [config, ignorePatternsText, owner, repo]);

  const handleTriggerReview = useCallback(async () => {
    const prNum = Number.parseInt(selectedPrNumber, 10);
    if (!Number.isFinite(prNum) || prNum <= 0) return;
    const pr = openPrs.find((p) => p.number === prNum);
    setTriggeringPr(prNum);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch("/api/github/pr-reviews/trigger", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repoOwner: owner,
          repoName: repo,
          prNumber: prNum,
          prTitle: pr?.title ?? null,
          prUrl: pr?.htmlUrl ?? null,
          headBranch: pr?.headBranch ?? null,
          baseBranch: pr?.baseBranch ?? null,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        throw new Error(json.error ?? `HTTP ${res.status}`);
      }
      setMessage(`Started PR review for #${prNum}.`);
      await loadAll();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to start PR review",
      );
    } finally {
      setTriggeringPr(null);
    }
  }, [loadAll, openPrs, owner, repo, selectedPrNumber]);

  const handleStopRun = useCallback(
    async (runId: string) => {
      setStoppingRunId(runId);
      setError(null);
      try {
        const res = await fetch(`/api/github/pr-reviews/${runId}/stop`, {
          method: "POST",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await loadAll();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to stop run");
      } finally {
        setStoppingRunId(null);
      }
    },
    [loadAll],
  );

  return (
    <div className="space-y-5">
      {error ? (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-600 dark:text-red-400">
          {error}
        </div>
      ) : null}
      {message ? (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-600 dark:text-emerald-400">
          {message}
        </div>
      ) : null}

      {/* Settings Card */}
      <section className="space-y-4 rounded-xl border border-border/80 bg-card/30 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldCheck className="size-4 text-foreground" strokeWidth={1.6} />
            <div>
              <h2 className="text-sm font-medium text-foreground">
                Automated PR reviews &amp; @entry-agents bot
              </h2>
              <p className="text-xs text-muted-foreground">
                Auto-review pull requests on open/push, or mention{" "}
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">
                  @entry-agents
                </code>{" "}
                in any PR or Issue comment to ask Entry to review, explain, or
                investigate.
              </p>
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            disabled={saving || loading}
            onClick={() => void handleSaveConfig()}
            className="h-8 gap-1.5 text-xs"
          >
            <Save className="size-3.5" strokeWidth={1.6} />
            <span>{saving ? "Saving..." : "Save settings"}</span>
          </Button>
        </div>

        <div className="grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-border/70 bg-background/60 px-3 py-2">
            <input
              type="checkbox"
              checked={config.enabled}
              onChange={(e) =>
                setConfig((prev) => ({ ...prev, enabled: e.target.checked }))
              }
              className="size-3.5 accent-foreground"
            />
            <span className="font-medium text-foreground">Auto-review PRs</span>
          </label>

          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-border/70 bg-background/60 px-3 py-2">
            <input
              type="checkbox"
              checked={config.triggerOnMention}
              onChange={(e) =>
                setConfig((prev) => ({
                  ...prev,
                  triggerOnMention: e.target.checked,
                }))
              }
              className="size-3.5 accent-foreground"
            />
            <span className="font-medium text-foreground">
              Respond to @entry-agents mentions
            </span>
          </label>

          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-border/70 bg-background/60 px-3 py-2">
            <input
              type="checkbox"
              checked={config.autoReviewDrafts}
              onChange={(e) =>
                setConfig((prev) => ({
                  ...prev,
                  autoReviewDrafts: e.target.checked,
                }))
              }
              className="size-3.5 accent-foreground"
            />
            <span className="font-medium text-foreground">
              Include draft PRs
            </span>
          </label>

          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-border/70 bg-background/60 px-3 py-2">
            <input
              type="checkbox"
              checked={config.notifyEmail}
              onChange={(e) =>
                setConfig((prev) => ({
                  ...prev,
                  notifyEmail: e.target.checked,
                }))
              }
              className="size-3.5 accent-foreground"
            />
            <span className="font-medium text-foreground">
              Email review summaries
            </span>
          </label>
        </div>

        <div className="grid gap-3 text-xs sm:grid-cols-2">
          <label className="space-y-1">
            <span className="font-medium text-foreground">
              Custom review rules (optional)
            </span>
            <textarea
              rows={2}
              value={config.customRules ?? ""}
              onChange={(e) =>
                setConfig((prev) => ({ ...prev, customRules: e.target.value }))
              }
              placeholder="E.g. Flag missing auth checks on API routes, check Drizzle migrations, verify error handling..."
              className="w-full rounded-md border border-border bg-background p-2 text-xs text-foreground focus:outline-none"
            />
          </label>

          <label className="space-y-1">
            <span className="font-medium text-foreground">
              Ignore path patterns (comma-separated)
            </span>
            <input
              type="text"
              value={ignorePatternsText}
              onChange={(e) => setIgnorePatternsText(e.target.value)}
              placeholder="*.lock, dist/*, docs/*"
              className="h-9 w-full rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground focus:outline-none"
            />
          </label>
        </div>
      </section>

      {/* Manual Trigger Bar */}
      <section className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-card/30 px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <Bot className="size-4 text-muted-foreground" strokeWidth={1.6} />
          <span className="text-xs font-medium text-foreground">
            Run review now:
          </span>
          <select
            value={selectedPrNumber}
            onChange={(e) => setSelectedPrNumber(e.target.value)}
            className="h-8 max-w-xs rounded-md border border-border bg-background px-2 text-xs text-foreground"
          >
            <option value="">Select an open pull request...</option>
            {openPrs.map((pr) => (
              <option key={pr.number} value={String(pr.number)}>
                #{pr.number} · {pr.title}
              </option>
            ))}
          </select>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!selectedPrNumber || triggeringPr !== null}
            onClick={() => void handleTriggerReview()}
            className="h-8 gap-1.5 text-xs"
          >
            <Play className="size-3" strokeWidth={1.7} />
            <span>{triggeringPr !== null ? "Starting..." : "Review PR"}</span>
          </Button>
        </div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => void loadAll()}
          disabled={loading}
          className="h-8 gap-1.5 text-xs"
        >
          <RefreshCw
            className={`size-3.5 ${loading ? "animate-spin" : ""}`}
            strokeWidth={1.6}
          />
          <span>Refresh</span>
        </Button>
      </section>

      {/* Runs List */}
      <section className="space-y-2">
        <h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
          Recent reviews &amp; @entry-agents runs ({runs.length})
        </h3>
        {runs.length === 0 ? (
          <div className="rounded-xl border border-border/80 bg-card/30 px-6 py-8 text-center text-xs text-muted-foreground">
            No PR reviews or @entry-agents bot runs recorded for {owner}/{repo}{" "}
            yet.
          </div>
        ) : (
          <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/80 bg-card/30">
            {runs.map((run) => {
              const findings = run.findings ?? [];
              const isActive =
                run.status === "running" || run.status === "queued";
              const isExpanded = expandedRunId === run.id;
              return (
                <div key={run.id} className="px-4 py-3.5">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs font-semibold text-foreground">
                          #{run.prNumber}
                        </span>
                        <span className="truncate text-xs font-medium text-foreground">
                          {run.prTitle ?? `Pull Request #${run.prNumber}`}
                        </span>
                        <span
                          className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10.5px] font-medium capitalize ${statusTone(run.status)}`}
                        >
                          {run.status}
                        </span>
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
                          {run.triggerType.replaceAll("_", " ")}
                        </span>
                        {findings.length > 0 ? (
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedRunId(isExpanded ? null : run.id)
                            }
                            className="inline-flex cursor-pointer items-center gap-1 rounded bg-muted/70 px-1.5 py-0.5 text-[10.5px] font-medium text-foreground hover:bg-muted"
                          >
                            {isExpanded ? (
                              <ChevronDown className="size-3" />
                            ) : (
                              <ChevronRight className="size-3" />
                            )}
                            <span>
                              {findings.length} finding
                              {findings.length === 1 ? "" : "s"}
                            </span>
                          </button>
                        ) : null}
                      </div>
                      {run.summary || run.errorMessage ? (
                        <p className="line-clamp-2 text-xs text-muted-foreground">
                          {run.errorMessage ?? run.summary}
                        </p>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {isActive ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={stoppingRunId === run.id}
                          onClick={() => void handleStopRun(run.id)}
                          className="h-7 gap-1 px-2.5 text-xs text-red-600 dark:text-red-400"
                        >
                          <Square className="size-3 fill-current" />
                          <span>Stop</span>
                        </Button>
                      ) : null}
                      {run.chatId ? (
                        <>
                          <Link
                            href={`/chats/${run.chatId}?fixPrReviewRunId=${run.id}`}
                            className="inline-flex h-7 items-center gap-1 rounded-md bg-foreground px-2.5 text-xs font-medium text-background transition-opacity hover:opacity-90"
                          >
                            <Wrench className="size-3" strokeWidth={1.6} />
                            <span>Fix in Entry</span>
                          </Link>
                          <Link
                            href={`/chats/${run.chatId}`}
                            className="inline-flex h-7 items-center gap-1 rounded-md border border-border/80 bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted/70"
                          >
                            <span>Open chat</span>
                            <ArrowUpRight
                              className="size-3.5"
                              strokeWidth={1.6}
                            />
                          </Link>
                        </>
                      ) : null}
                    </div>
                  </div>

                  {isExpanded && findings.length > 0 ? (
                    <div className="mt-3 space-y-2 border-t border-border/60 pt-3">
                      {findings.map((f, idx) => (
                        <div
                          key={`${run.id}-finding-${idx}`}
                          className="flex flex-col gap-2 rounded-lg border border-border/70 bg-background/60 p-3 sm:flex-row sm:items-start sm:justify-between"
                        >
                          <div className="min-w-0 space-y-1 text-xs">
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${severityTone(f.severity)}`}
                              >
                                {f.severity}
                              </span>
                              <span className="font-medium text-foreground">
                                {f.title}
                              </span>
                              {f.file ? (
                                <span className="font-mono text-[11px] text-muted-foreground">
                                  {f.file}
                                  {f.line ? `:${f.line}` : ""}
                                </span>
                              ) : null}
                            </div>
                            <p className="text-muted-foreground">
                              {f.description}
                            </p>
                          </div>
                          {run.chatId ? (
                            <Link
                              href={`/chats/${run.chatId}?fixPrReviewRunId=${run.id}&findingIndex=${idx}`}
                              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border/80 bg-background px-2.5 text-[11px] font-medium text-foreground hover:bg-muted/70"
                            >
                              <Wrench className="size-3" strokeWidth={1.6} />
                              <span>Fix this</span>
                            </Link>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
