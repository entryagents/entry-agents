"use client";

import {
  CheckCircle2,
  CircleDot,
  ExternalLink,
  MessageSquare,
  MessageSquarePlus,
  Search,
} from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import {
  buildChatLinkForRepo,
  formatRelativeTimeShort,
  sanitizeHexColor,
  type RepoOverviewIssue,
} from "@/lib/github/repo-overview";

type IssueFilter = "open" | "closed" | "all";

type GitHubIssueListProps = {
  owner: string;
  repo: string;
  defaultBranch: string;
  issues: RepoOverviewIssue[];
};

export function GitHubIssueList({
  owner,
  repo,
  defaultBranch,
  issues,
}: GitHubIssueListProps) {
  const [filter, setFilter] = useState<IssueFilter>("open");
  const [query, setQuery] = useState("");

  const counts = useMemo(() => {
    let open = 0;
    let closed = 0;
    for (const issue of issues) {
      if (issue.state === "open") {
        open += 1;
      } else {
        closed += 1;
      }
    }
    return { open, closed, all: issues.length };
  }, [issues]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return issues.filter((issue) => {
      if (filter !== "all" && issue.state !== filter) {
        return false;
      }
      if (!q) {
        return true;
      }
      return (
        issue.title.toLowerCase().includes(q) ||
        `#${issue.number}`.includes(q) ||
        issue.author.toLowerCase().includes(q) ||
        issue.labels.some((l) => l.name.toLowerCase().includes(q))
      );
    });
  }, [filter, issues, query]);

  const filterOptions: Array<{
    id: IssueFilter;
    label: string;
    count: number;
  }> = [
    { id: "open", label: "Open", count: counts.open },
    { id: "closed", label: "Closed", count: counts.closed },
    { id: "all", label: "All", count: counts.all },
  ];

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="inline-flex w-fit items-center gap-1 rounded-lg border border-border/70 bg-muted/30 p-0.5">
          {filterOptions.map((option) => {
            const active = filter === option.id;
            return (
              <button
                key={option.id}
                type="button"
                onClick={() => setFilter(option.id)}
                className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] cursor-pointer ${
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
            placeholder="Filter issues"
            className="h-8 w-full rounded-lg border border-border/80 bg-background pr-3 pl-8 text-xs text-foreground placeholder:text-muted-foreground/70 focus:border-foreground/30 focus:outline-none"
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-xl border border-border/70 bg-card/30 px-6 py-12 text-center">
          <CircleDot
            className="mx-auto size-5 text-muted-foreground/70"
            strokeWidth={1.5}
          />
          <p className="mt-2.5 text-sm font-medium text-foreground">
            No matching issues
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {query
              ? "Try adjusting your search query"
              : "GitHub issues for this repository will appear here"}
          </p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-border/80 bg-card/30 divide-y divide-border/60">
          {filtered.map((issue) => (
            <div
              key={issue.number}
              className="flex flex-col gap-2.5 px-4 py-3 transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/35 sm:flex-row sm:items-start sm:justify-between"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                {issue.state === "open" ? (
                  <CircleDot
                    className="mt-0.5 size-4 shrink-0 text-emerald-500"
                    strokeWidth={1.7}
                    aria-label="Open issue"
                  />
                ) : (
                  <CheckCircle2
                    className="mt-0.5 size-4 shrink-0 text-violet-500"
                    strokeWidth={1.7}
                    aria-label="Closed issue"
                  />
                )}
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <a
                      href={issue.htmlUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-[13.5px] font-medium leading-snug text-foreground hover:underline"
                    >
                      {issue.title}
                    </a>
                    {issue.labels.slice(0, 4).map((label) => {
                      const hex = sanitizeHexColor(label.color);
                      return (
                        <span
                          key={label.name}
                          className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 text-[10.5px] font-medium text-foreground/85"
                        >
                          <span
                            className="size-1.5 rounded-full"
                            style={{ backgroundColor: hex }}
                          />
                          {label.name}
                        </span>
                      );
                    })}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11.5px] text-muted-foreground">
                    <span className="font-mono tabular-nums text-foreground/80">
                      #{issue.number}
                    </span>
                    <span>opened by {issue.author}</span>
                    <span>
                      updated {formatRelativeTimeShort(issue.updatedAt)}
                    </span>
                    {issue.comments > 0 ? (
                      <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                        <MessageSquare className="size-3" strokeWidth={1.6} />
                        {issue.comments}
                      </span>
                    ) : null}
                  </div>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5 pl-6 sm:pl-0">
                <Link
                  href={buildChatLinkForRepo({
                    owner,
                    repo,
                    branch: defaultBranch,
                    prompt: `Fix issue #${issue.number}: ${issue.title}\n${issue.htmlUrl}`,
                  })}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border/80 bg-background px-2.5 text-[11.5px] font-medium text-foreground transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/70"
                >
                  <MessageSquarePlus className="size-3" strokeWidth={1.6} />
                  <span>Fix in chat</span>
                </Link>
                <a
                  href={issue.htmlUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`View issue #${issue.number} on GitHub`}
                  className="grid size-7 place-items-center rounded-md border border-border/80 bg-background text-muted-foreground transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/70 hover:text-foreground"
                >
                  <ExternalLink className="size-3.5" strokeWidth={1.6} />
                </a>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
