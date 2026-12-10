"use client";

import {
  Check,
  ChevronDown,
  ExternalLink,
  GitBranch,
  GitFork,
  Lock,
  MessageSquarePlus,
  RefreshCw,
  Star,
} from "lucide-react";
import Link from "next/link";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SidebarTrigger } from "@/components/ui/sidebar";
import {
  buildChatLinkForRepo,
  formatRelativeTimeShort,
  type ConnectedRepoItem,
  type RepoOverviewSummary,
} from "@/lib/github/repo-overview";

type GitHubRepoHeaderProps = {
  owner: string;
  repo: string;
  summary: RepoOverviewSummary | null;
  connectedRepos: ConnectedRepoItem[];
  activeBranch: string | null;
  refreshing: boolean;
  lastSyncedAt: string | null;
  onRefresh: () => void;
  onSelectRepo: (owner: string, repo: string) => void;
};

export function GitHubRepoHeader({
  owner,
  repo,
  summary,
  connectedRepos,
  activeBranch,
  refreshing,
  lastSyncedAt,
  onRefresh,
  onSelectRepo,
}: GitHubRepoHeaderProps) {
  const fullName = summary?.fullName ?? `${owner}/${repo}`;
  const defaultBranch = summary?.defaultBranch ?? activeBranch ?? "main";
  const githubUrl = summary?.htmlUrl ?? `https://github.com/${owner}/${repo}`;
  const newChatHref = buildChatLinkForRepo({
    owner,
    repo,
    branch: activeBranch ?? defaultBranch,
  });

  return (
    <header className="border-b border-border/70 bg-background/95 backdrop-blur-sm">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 px-4 py-4 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <SidebarTrigger className="md:hidden" />

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="inline-flex min-w-0 items-center gap-1.5 rounded-lg px-2 py-1 text-left transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/70 cursor-pointer"
                >
                  <span className="truncate text-[15px] font-medium tracking-tight text-muted-foreground">
                    {owner}
                  </span>
                  <span className="text-muted-foreground/50">/</span>
                  <span className="truncate text-[15px] font-semibold tracking-tight text-foreground">
                    {repo}
                  </span>
                  <ChevronDown
                    className="ml-0.5 size-3.5 shrink-0 text-muted-foreground"
                    strokeWidth={1.6}
                  />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-64">
                <div className="px-2 py-1.5 text-[11px] font-medium text-muted-foreground">
                  Connected repositories
                </div>
                {connectedRepos.length > 0 ? (
                  connectedRepos.map((item) => {
                    const isCurrent =
                      item.fullName.toLowerCase() === fullName.toLowerCase();
                    return (
                      <DropdownMenuItem
                        key={item.fullName}
                        onSelect={() => onSelectRepo(item.owner, item.repo)}
                        className="flex items-center justify-between gap-2 text-xs"
                      >
                        <span className="truncate font-mono text-[12px]">
                          {item.fullName}
                        </span>
                        {isCurrent ? (
                          <Check
                            className="size-3.5 shrink-0 text-foreground"
                            strokeWidth={1.75}
                          />
                        ) : null}
                      </DropdownMenuItem>
                    );
                  })
                ) : (
                  <div className="px-2 py-2 text-xs text-muted-foreground">
                    No other connected repositories
                  </div>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem asChild className="text-xs">
                  <Link href="/settings/connections">
                    Manage GitHub connections
                  </Link>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            {summary ? (
              <span className="hidden items-center gap-1 rounded-md border border-border/80 bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-muted-foreground sm:inline-flex">
                {summary.private ? (
                  <Lock className="size-3" strokeWidth={1.6} />
                ) : null}
                {summary.private ? "Private" : "Public"}
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={onRefresh}
              disabled={refreshing}
              title={
                lastSyncedAt
                  ? `Synced ${formatRelativeTimeShort(lastSyncedAt)}`
                  : "Refresh repository status"
              }
              aria-label="Refresh repository status"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/80 bg-background px-2.5 text-xs font-medium text-muted-foreground transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/60 hover:text-foreground disabled:opacity-60 cursor-pointer"
            >
              <RefreshCw
                className={`size-3.5 ${refreshing ? "animate-spin" : ""}`}
                strokeWidth={1.6}
              />
              <span className="hidden sm:inline">Refresh</span>
            </button>

            <a
              href={githubUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/80 bg-background px-2.5 text-xs font-medium text-muted-foreground transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/60 hover:text-foreground"
            >
              <ExternalLink className="size-3.5" strokeWidth={1.6} />
              <span className="hidden sm:inline">GitHub</span>
            </a>

            <Link
              href={newChatHref}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-medium text-background transition-opacity duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:opacity-90"
            >
              <MessageSquarePlus className="size-3.5" strokeWidth={1.7} />
              <span>New chat</span>
            </Link>
          </div>
        </div>

        {summary ? (
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-xs text-muted-foreground">
            <p className="min-w-0 truncate">
              {summary.description || "Connected GitHub repository"}
            </p>
            <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] tabular-nums">
              <span className="inline-flex items-center gap-1">
                <GitBranch className="size-3.5" strokeWidth={1.6} />
                {defaultBranch}
              </span>
              {summary.language ? (
                <span className="text-foreground/80">{summary.language}</span>
              ) : null}
              <span className="inline-flex items-center gap-1">
                <Star className="size-3.5" strokeWidth={1.6} />
                {summary.stars.toLocaleString()}
              </span>
              <span className="inline-flex items-center gap-1">
                <GitFork className="size-3.5" strokeWidth={1.6} />
                {summary.forks.toLocaleString()}
              </span>
              {summary.pushedAt ? (
                <span className="hidden sm:inline">
                  Pushed {formatRelativeTimeShort(summary.pushedAt)}
                </span>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </header>
  );
}
