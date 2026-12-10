"use client";

import {
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  MessageSquarePlus,
  Shield,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  buildChatLinkForRepo,
  formatRelativeTimeShort,
  type RepoOverviewBranch,
  type RepoOverviewCommit,
} from "@/lib/github/repo-overview";

type GitHubCommitListProps = {
  commits: RepoOverviewCommit[];
  branches: RepoOverviewBranch[];
  activeBranch: string;
  onSelectBranch: (branch: string) => void;
};

export function GitHubCommitList({
  commits,
  branches,
  activeBranch,
  onSelectBranch,
}: GitHubCommitListProps) {
  const [copiedSha, setCopiedSha] = useState<string | null>(null);

  const handleCopySha = async (sha: string) => {
    try {
      await navigator.clipboard.writeText(sha);
      setCopiedSha(sha);
      setTimeout(() => {
        setCopiedSha((current) => (current === sha ? null : current));
      }, 1600);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="inline-flex h-8 max-w-full items-center gap-1.5 rounded-lg border border-border/80 bg-background px-2.5 text-xs font-medium text-foreground transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/60 cursor-pointer"
            >
              <GitBranch
                className="size-3.5 shrink-0 text-muted-foreground"
                strokeWidth={1.6}
              />
              <span className="max-w-[200px] truncate font-mono">
                {activeBranch}
              </span>
              <ChevronDown
                className="size-3.5 shrink-0 text-muted-foreground"
                strokeWidth={1.6}
              />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            className="max-h-72 w-64 overflow-y-auto"
          >
            {branches.map((branch) => (
              <DropdownMenuItem
                key={branch.name}
                onSelect={() => onSelectBranch(branch.name)}
                className="flex items-center justify-between gap-2 text-xs"
              >
                <span className="truncate font-mono">{branch.name}</span>
                {branch.name === activeBranch ? (
                  <Check
                    className="size-3.5 shrink-0 text-foreground"
                    strokeWidth={1.75}
                  />
                ) : null}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
          Showing latest {commits.length} commits
        </span>
      </div>

      {commits.length === 0 ? (
        <div className="rounded-xl border border-border/70 bg-card/30 px-6 py-12 text-center">
          <GitCommitHorizontal
            className="mx-auto size-5 text-muted-foreground/70"
            strokeWidth={1.5}
          />
          <p className="mt-2.5 text-sm font-medium text-foreground">
            No commits on this branch
          </p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-border/80 bg-card/30 divide-y divide-border/60">
          {commits.map((commit) => {
            const isCopied = copiedSha === commit.sha;
            return (
              <div
                key={commit.sha}
                className="flex flex-col gap-2 px-4 py-3 transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/35 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <a
                    href={commit.htmlUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="block truncate text-[13.5px] font-medium text-foreground hover:underline"
                  >
                    {commit.headline}
                  </a>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-muted-foreground">
                    <span className="text-foreground/80">
                      {commit.authorLogin ?? commit.author}
                    </span>
                    <span>
                      committed {formatRelativeTimeShort(commit.date)}
                    </span>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleCopySha(commit.sha)}
                    className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border/80 bg-background px-2 font-mono text-[11.5px] tabular-nums text-muted-foreground transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/70 hover:text-foreground cursor-pointer"
                    title="Copy commit SHA"
                  >
                    <span>{commit.shortSha}</span>
                    {isCopied ? (
                      <Check
                        className="size-3 text-emerald-500"
                        strokeWidth={2}
                      />
                    ) : (
                      <Copy className="size-3" strokeWidth={1.6} />
                    )}
                  </button>
                  <a
                    href={commit.htmlUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`View commit ${commit.shortSha} on GitHub`}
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

type GitHubBranchListProps = {
  owner: string;
  repo: string;
  branches: RepoOverviewBranch[];
  onInspectCommits: (branch: string) => void;
};

export function GitHubBranchList({
  owner,
  repo,
  branches,
  onInspectCommits,
}: GitHubBranchListProps) {
  if (branches.length === 0) {
    return (
      <div className="rounded-xl border border-border/70 bg-card/30 px-6 py-12 text-center">
        <GitBranch
          className="mx-auto size-5 text-muted-foreground/70"
          strokeWidth={1.5}
        />
        <p className="mt-2.5 text-sm font-medium text-foreground">
          No branches found
        </p>
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-xl border border-border/80 bg-card/30 divide-y divide-border/60">
      {branches.map((branch) => {
        const chatHref = buildChatLinkForRepo({
          owner,
          repo,
          branch: branch.name,
        });
        return (
          <div
            key={branch.name}
            className="flex flex-col gap-2.5 px-4 py-3 transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/35 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <GitBranch
                className="size-3.5 shrink-0 text-muted-foreground"
                strokeWidth={1.6}
              />
              <button
                type="button"
                onClick={() => onInspectCommits(branch.name)}
                className="max-w-full truncate font-mono text-[13px] font-medium text-foreground hover:underline cursor-pointer"
              >
                {branch.name}
              </button>
              {branch.isDefault ? (
                <span className="rounded-md border border-border/80 bg-muted/60 px-1.5 py-0.5 text-[10.5px] font-medium text-foreground/85">
                  Default
                </span>
              ) : null}
              {branch.protected ? (
                <span className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground">
                  <Shield className="size-2.5" strokeWidth={1.7} />
                  Protected
                </span>
              ) : null}
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                {branch.shortSha}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => onInspectCommits(branch.name)}
                className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border/80 bg-background px-2.5 text-[11.5px] font-medium text-muted-foreground transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/70 hover:text-foreground cursor-pointer"
              >
                <GitCommitHorizontal className="size-3.5" strokeWidth={1.6} />
                <span>Commits</span>
              </button>
              <Link
                href={chatHref}
                className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border/80 bg-background px-2.5 text-[11.5px] font-medium text-foreground transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/70"
              >
                <MessageSquarePlus className="size-3" strokeWidth={1.6} />
                <span>New chat</span>
              </Link>
            </div>
          </div>
        );
      })}
    </div>
  );
}
