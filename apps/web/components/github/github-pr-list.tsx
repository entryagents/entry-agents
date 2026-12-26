"use client";

import {
  ArrowRight,
  Check,
  Clock,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  MessageSquarePlus,
  ShieldCheck,
  Search,
  X,
} from "lucide-react";
import Link from "next/link";
import {
  buildReviewChatHref,
  buildReviewHistoryHref,
} from "@/lib/github/review-history";
import { useMemo, useState } from "react";
import {
  buildChatLinkForRepo,
  formatRelativeTimeShort,
  type GitHubCheckRollup,
  type GitHubPrState,
  type RepoOverviewPullRequest,
} from "@/lib/github/repo-overview";

type PrFilter = "all" | "open" | "merged" | "closed";

type GitHubPrListProps = {
  owner: string;
  repo: string;
  pullRequests: RepoOverviewPullRequest[];
};

function PrStateIcon({ state }: { state: GitHubPrState }) {
  switch (state) {
    case "open":
      return (
        <GitPullRequest
          className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
          strokeWidth={1.6}
          aria-label="Open pull request"
        />
      );
    case "draft":
      return (
        <GitPullRequestDraft
          className="mt-0.5 size-4 shrink-0 text-muted-foreground"
          strokeWidth={1.6}
          aria-label="Draft pull request"
        />
      );
    case "merged":
      return (
        <GitMerge
          className="mt-0.5 size-4 shrink-0 text-purple-600 dark:text-purple-400"
          strokeWidth={1.6}
          aria-label="Merged pull request"
        />
      );
    case "closed":
      return (
        <GitPullRequestClosed
          className="mt-0.5 size-4 shrink-0 text-red-600 dark:text-red-400"
          strokeWidth={1.6}
          aria-label="Closed pull request"
        />
      );
  }
}

function PrStateBadge({ state }: { state: GitHubPrState }) {
  switch (state) {
    case "open":
      return (
        <span className="inline-flex items-center rounded-md border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
          Open
        </span>
      );
    case "draft":
      return (
        <span className="inline-flex items-center rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
          Draft
        </span>
      );
    case "merged":
      return (
        <span className="inline-flex items-center rounded-md border border-purple-500/25 bg-purple-500/10 px-1.5 py-0.5 text-[11px] font-medium text-purple-700 dark:text-purple-300">
          Merged
        </span>
      );
    case "closed":
      return (
        <span className="inline-flex items-center rounded-md border border-red-500/25 bg-red-500/10 px-1.5 py-0.5 text-[11px] font-medium text-red-700 dark:text-red-300">
          Closed
        </span>
      );
  }
}

function CheckStatusBadge({ state }: { state: GitHubCheckRollup | null }) {
  if (!state || state === "neutral") {
    return null;
  }
  if (state === "success") {
    return (
      <span
        className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400"
        title="All checks passed"
      >
        <Check className="size-3.5" strokeWidth={1.8} />
        <span className="hidden sm:inline">Checks passing</span>
      </span>
    );
  }
  if (state === "failure") {
    return (
      <span
        className="inline-flex items-center gap-1 text-[11px] font-medium text-destructive"
        title="Checks failed"
      >
        <X className="size-3.5" strokeWidth={1.8} />
        <span className="hidden sm:inline">Checks failing</span>
      </span>
    );
  }
  return (
    <span
      className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground"
      title="Checks running"
    >
      <Clock className="size-3.5" strokeWidth={1.6} />
      <span className="hidden sm:inline">Checks pending</span>
    </span>
  );
}

export function GitHubPrList({ owner, repo, pullRequests }: GitHubPrListProps) {
  const [filter, setFilter] = useState<PrFilter>("all");
  const [query, setQuery] = useState("");

  const counts = useMemo(() => {
    let open = 0;
    let merged = 0;
    let closed = 0;
    for (const pr of pullRequests) {
      if (pr.state === "open" || pr.state === "draft") {
        open += 1;
      } else if (pr.state === "merged") {
        merged += 1;
      } else {
        closed += 1;
      }
    }
    return { all: pullRequests.length, open, merged, closed };
  }, [pullRequests]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return pullRequests.filter((pr) => {
      if (filter === "open" && pr.state !== "open" && pr.state !== "draft") {
        return false;
      }
      if (filter === "merged" && pr.state !== "merged") {
        return false;
      }
      if (filter === "closed" && pr.state !== "closed") {
        return false;
      }
      if (!q) {
        return true;
      }
      return (
        pr.title.toLowerCase().includes(q) ||
        `#${pr.number}`.includes(q) ||
        pr.author.toLowerCase().includes(q) ||
        pr.headBranch.toLowerCase().includes(q)
      );
    });
  }, [filter, pullRequests, query]);

  const filterOptions: Array<{ id: PrFilter; label: string; count: number }> = [
    { id: "all", label: "All", count: counts.all },
    { id: "open", label: "Open", count: counts.open },
    { id: "merged", label: "Merged", count: counts.merged },
    { id: "closed", label: "Closed", count: counts.closed },
  ];

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="inline-flex w-fit max-w-full items-center gap-1 overflow-x-auto rounded-lg border border-border/70 bg-muted/30 p-0.5">
          {filterOptions.map((option) => {
            const active = filter === option.id;
            return (
              <button
                key={option.id}
                type="button"
                onClick={() => setFilter(option.id)}
                className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] cursor-pointer ${
                  active
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <span>{option.label}</span>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {option.count}
                </span>
              </button>
            );
          })}
        </div>

        <div className="relative w-full sm:w-64">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
            strokeWidth={1.6}
          />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter pull requests"
            className="h-8 w-full rounded-lg border border-border/80 bg-background pr-3 pl-8 text-xs text-foreground placeholder:text-muted-foreground/70 focus:border-foreground/30 focus:outline-none"
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-xl border border-border/70 bg-card/30 px-6 py-12 text-center">
          <GitPullRequest
            className="mx-auto size-5 text-muted-foreground/70"
            strokeWidth={1.5}
          />
          <p className="mt-2.5 text-sm font-medium text-foreground">
            No matching pull requests
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {query
              ? "Try a different filter or search query"
              : "Pull requests opened on this repository will appear here"}
          </p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-border/80 bg-card/30 divide-y divide-border/60">
          {filtered.map((pr) => {
            const chatHref =
              pr.linkedChatUrl ||
              buildChatLinkForRepo({
                owner,
                repo,
                branch:
                  pr.state === "open" || pr.state === "draft"
                    ? pr.headBranch
                    : pr.baseBranch,
                prompt: `Work on PR #${pr.number}: ${pr.title}\n${pr.htmlUrl}`,
              });
            return (
              <div
                key={pr.number}
                className="flex flex-col gap-2.5 px-4 py-3 transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/35 sm:flex-row sm:items-start sm:justify-between"
              >
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  <PrStateIcon state={pr.state} />
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <a
                        href={pr.htmlUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[13.5px] font-medium leading-snug text-foreground hover:underline"
                      >
                        {pr.title}
                      </a>
                      <PrStateBadge state={pr.state} />
                      {pr.labels.slice(0, 3).map((label) => (
                        <span
                          key={label.name}
                          className="inline-flex items-center rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground"
                        >
                          {label.name}
                        </span>
                      ))}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11.5px] text-muted-foreground">
                      <span className="font-mono tabular-nums text-foreground/80">
                        #{pr.number}
                      </span>
                      <span>by {pr.author}</span>
                      <span>
                        {pr.mergedAt
                          ? `merged ${formatRelativeTimeShort(pr.mergedAt)}`
                          : pr.closedAt
                            ? `closed ${formatRelativeTimeShort(pr.closedAt)}`
                            : `updated ${formatRelativeTimeShort(pr.updatedAt)}`}
                      </span>
                      {pr.headBranch ? (
                        <span className="inline-flex max-w-full items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5 font-mono text-[10.5px] text-foreground/75">
                          <span className="max-w-[140px] truncate">
                            {pr.headBranch}
                          </span>
                          <ArrowRight
                            className="size-2.5 shrink-0 text-muted-foreground"
                            strokeWidth={1.8}
                          />
                          <span className="max-w-[100px] truncate">
                            {pr.baseBranch}
                          </span>
                        </span>
                      ) : null}
                      <CheckStatusBadge state={pr.checkState} />
                    </div>
                  </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2 pl-6 sm:pl-0">
                  {pr.latestReview ? (
                    <Link
                      href={buildReviewChatHref(pr.latestReview.chatId)}
                      className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium hover:bg-muted/70"
                      title={
                        pr.latestReview.headSha === pr.headSha
                          ? "Open the linked review chat"
                          : "Open the linked review chat for an earlier commit"
                      }
                    >
                      <ShieldCheck className="size-3.5" strokeWidth={1.6} />{" "}
                      Review chat
                      {pr.latestReview.headSha !== pr.headSha ? (
                        <span className="text-muted-foreground">· Earlier</span>
                      ) : null}
                    </Link>
                  ) : null}
                  <Link
                    href={buildReviewHistoryHref(owner, repo, pr.number)}
                    className="inline-flex min-h-8 items-center rounded-lg px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    {pr.latestReview ? "Review history" : "Reviews"}
                  </Link>
                  <Link
                    href={chatHref}
                    className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border/80 bg-background px-2.5 text-[11.5px] font-medium text-foreground transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/70"
                  >
                    <MessageSquarePlus className="size-3" strokeWidth={1.6} />
                    <span>
                      {pr.linkedChatUrl ? "Work chat" : "Start work chat"}
                    </span>
                  </Link>
                  <a
                    href={pr.htmlUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`View PR #${pr.number} on GitHub`}
                    className="grid size-7 place-items-center rounded-md border border-border/80 bg-background text-muted-foreground transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/70 hover:text-foreground"
                  >
                    <ExternalLink className="size-3.5" strokeWidth={1.6} />
                  </a>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
