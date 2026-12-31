"use client";

import {
  AlertCircle,
  CircleDot,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Settings,
  ShieldCheck,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import type {
  ConnectedRepoItem,
  RepoOverviewResponse,
} from "@/lib/github/repo-overview";
import { GitHubBranchList, GitHubCommitList } from "./github-commits-branches";
import { GitHubIssueList } from "./github-issue-list";
import { GitHubPrList } from "./github-pr-list";
import { GitHubPrReviewsPanel } from "./github-pr-reviews-panel";
import { GitHubRepoHeader } from "./github-repo-header";
import { buildReviewHistoryHref } from "@/lib/github/review-history";

type RepoHubTab = "pulls" | "issues" | "commits" | "branches" | "reviews";

const LIVE_POLL_INTERVAL_MS = 30_000;

type GitHubRepoHubClientProps = {
  owner: string;
  repo: string;
  initialConnectedRepos: ConnectedRepoItem[];
  initialTab?: RepoHubTab;
  initialReviewPrNumber?: number | null;
};

export function GitHubRepoHubClient({
  owner,
  repo,
  initialConnectedRepos,
  initialTab = "pulls",
  initialReviewPrNumber = null,
}: GitHubRepoHubClientProps) {
  const router = useRouter();
  const [activeTab, setActiveTab] = useState<RepoHubTab>(initialTab);
  const tabListRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const row = tabListRef.current;
    const tab = row?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    if (!row || !tab) return;
    const bounds = row.getBoundingClientRect();
    const item = tab.getBoundingClientRect();
    if (item.right > bounds.right) row.scrollLeft += item.right - bounds.right;
    else if (item.left < bounds.left) row.scrollLeft -= bounds.left - item.left;
  }, [activeTab]);
  const [reviewPrNumber, setReviewPrNumber] = useState<number | null>(
    initialReviewPrNumber,
  );
  useEffect(() => {
    setActiveTab(initialTab);
    setReviewPrNumber(initialReviewPrNumber);
  }, [initialTab, initialReviewPrNumber]);
  const navigateReviewPr = useCallback(
    (prNumber: number | null) => {
      setReviewPrNumber(prNumber);
      router.replace(buildReviewHistoryHref(owner, repo, prNumber), {
        scroll: false,
      });
    },
    [owner, repo, router],
  );
  const selectTab = useCallback(
    (tab: RepoHubTab) => {
      setActiveTab(tab);
      const url = `/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
      router.replace(
        tab === "reviews"
          ? buildReviewHistoryHref(owner, repo, reviewPrNumber)
          : tab === "pulls"
            ? url
            : `${url}?tab=${tab}`,
        { scroll: false },
      );
    },
    [owner, repo, reviewPrNumber, router],
  );
  const [selectedBranch, setSelectedBranch] = useState<string | null>(null);
  const [data, setData] = useState<RepoOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const inFlightRef = useRef(false);

  const loadOverview = useCallback(
    async (opts?: { branch?: string | null; background?: boolean }) => {
      if (inFlightRef.current) {
        return;
      }
      inFlightRef.current = true;
      const isBackground = opts?.background === true;
      if (isBackground) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }

      try {
        const query = new URLSearchParams({ owner, repo });
        const branchToFetch =
          opts?.branch !== undefined ? opts.branch : selectedBranch;
        if (branchToFetch) {
          query.set("branch", branchToFetch);
        }

        const response = await fetch(
          `/api/github/repo-overview?${query.toString()}`,
          { cache: "no-store" },
        );
        const json = (await response.json()) as RepoOverviewResponse;
        setData(json);
        if (!response.ok || json.error) {
          setErrorMessage(
            json.error ?? "Unable to load repository activity from GitHub.",
          );
        } else {
          setErrorMessage(null);
        }
      } catch {
        setErrorMessage("Network error while loading repository activity.");
      } finally {
        inFlightRef.current = false;
        setLoading(false);
        setRefreshing(false);
      }
    },
    [owner, repo, selectedBranch],
  );

  useEffect(() => {
    setSelectedBranch(null);
    void loadOverview({ branch: null, background: false });
  }, [owner, repo, loadOverview]);

  // Auto-refresh live PR & CI state every 30s and whenever the tab regains
  // focus so open PRs automatically switch colors when merged or closed.
  useEffect(() => {
    const refreshIfVisible = () => {
      if (document.visibilityState === "visible") {
        void loadOverview({ background: true });
      }
    };

    const intervalId = window.setInterval(
      refreshIfVisible,
      LIVE_POLL_INTERVAL_MS,
    );
    window.addEventListener("focus", refreshIfVisible);
    document.addEventListener("visibilitychange", refreshIfVisible);

    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener("focus", refreshIfVisible);
      document.removeEventListener("visibilitychange", refreshIfVisible);
    };
  }, [loadOverview]);

  const connectedRepos = data?.connectedRepos ?? initialConnectedRepos;
  const openPrCount = useMemo(
    () =>
      (data?.pullRequests ?? []).filter(
        (pr) => pr.state === "open" || pr.state === "draft",
      ).length,
    [data?.pullRequests],
  );
  const openIssueCount = useMemo(
    () => (data?.issues ?? []).filter((i) => i.state === "open").length,
    [data?.issues],
  );

  const handleSelectRepo = useCallback(
    (nextOwner: string, nextRepo: string) => {
      router.push(
        `/github/${encodeURIComponent(nextOwner)}/${encodeURIComponent(nextRepo)}`,
      );
    },
    [router],
  );

  const handleSelectBranch = useCallback(
    (nextBranch: string) => {
      setSelectedBranch(nextBranch);
      void loadOverview({ branch: nextBranch, background: true });
    },
    [loadOverview],
  );

  const handleInspectBranchCommits = useCallback(
    (branchName: string) => {
      setSelectedBranch(branchName);
      setActiveTab("commits");
      void loadOverview({ branch: branchName, background: true });
    },
    [loadOverview],
  );

  const tabs: Array<{
    id: RepoHubTab;
    label: string;
    count: number;
    icon: typeof GitPullRequest;
  }> = [
    {
      id: "pulls",
      label: "Pull requests",
      count: openPrCount,
      icon: GitPullRequest,
    },
    {
      id: "issues",
      label: "Issues",
      count: openIssueCount,
      icon: CircleDot,
    },
    {
      id: "commits",
      label: "Commits",
      count: data?.commits.length ?? 0,
      icon: GitCommitHorizontal,
    },
    {
      id: "branches",
      label: "Branches",
      count: data?.branches.length ?? 0,
      icon: GitBranch,
    },
    {
      id: "reviews",
      label: "PR Reviews",
      count: 0,
      icon: ShieldCheck,
    },
  ];

  const activeBranchName =
    data?.activeBranch ?? selectedBranch ?? data?.repo?.defaultBranch ?? "main";

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-x-hidden bg-background">
      <GitHubRepoHeader
        owner={owner}
        repo={repo}
        summary={data?.repo ?? null}
        connectedRepos={connectedRepos}
        activeBranch={activeBranchName}
        refreshing={refreshing}
        lastSyncedAt={data?.fetchedAt ?? null}
        onRefresh={() => void loadOverview({ background: true })}
        onSelectRepo={handleSelectRepo}
      />

      {/* GitHub-style tab navigation bar */}
      <div className="border-b border-border/70 bg-background">
        <div
          ref={tabListRef}
          role="group"
          aria-label="Repository sections"
          className="mx-auto flex w-full max-w-5xl items-center gap-1 overflow-x-auto px-4 sm:px-6"
        >
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => selectTab(tab.id)}
                aria-pressed={isActive}
                className={`relative inline-flex h-11 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring shrink-0 items-center gap-2 px-3 text-[13px] font-medium transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] cursor-pointer ${
                  isActive
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Icon className="size-4" strokeWidth={1.6} />
                <span>{tab.label}</span>
                {tab.id !== "reviews" ? (
                  <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10.5px] leading-none tabular-nums text-muted-foreground">
                    {tab.count}
                  </span>
                ) : null}
                {isActive ? (
                  <span className="absolute right-2 bottom-0 left-2 h-[2px] rounded-full bg-foreground" />
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      {/* Main scrollable content */}
      <main className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-5xl px-4 py-5 sm:px-6">
          {activeTab === "reviews" ? (
            <GitHubPrReviewsPanel
              key={`${owner}/${repo}`}
              owner={owner}
              repo={repo}
              pullRequests={data?.pullRequests ?? []}
              selectedPrNumber={reviewPrNumber}
              onSelectPrNumber={navigateReviewPr}
              liveMetadataAvailable={Boolean(
                data?.repo &&
                !errorMessage &&
                data.repo.owner.toLowerCase() === owner.toLowerCase() &&
                data.repo.repo.toLowerCase() === repo.toLowerCase(),
              )}
            />
          ) : loading ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <Skeleton className="h-8 w-56 rounded-lg" />
                <Skeleton className="h-8 w-48 rounded-lg" />
              </div>
              <div className="overflow-hidden rounded-xl border border-border/70 divide-y divide-border/60">
                {[1, 2, 3, 4, 5].map((i) => (
                  <div key={i} className="space-y-2 px-4 py-3.5">
                    <Skeleton className="h-4 w-2/3" />
                    <Skeleton className="h-3 w-1/3" />
                  </div>
                ))}
              </div>
            </div>
          ) : errorMessage && !data?.repo ? (
            <div className="rounded-xl border border-border/80 bg-card/30 px-6 py-12 text-center">
              <AlertCircle
                className="mx-auto size-5 text-muted-foreground"
                strokeWidth={1.6}
              />
              <p className="mt-3 text-sm font-medium text-foreground">
                Could not load {owner}/{repo}
              </p>
              <p className="mx-auto mt-1 max-w-md text-xs text-muted-foreground">
                {errorMessage}
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => void loadOverview({ background: false })}
                  className="inline-flex h-8 items-center rounded-lg border border-border/80 bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted/60 cursor-pointer"
                >
                  Try again
                </button>
                <Link
                  href="/settings/accounts"
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-medium text-background transition-opacity hover:opacity-90"
                >
                  <Settings className="size-3.5" strokeWidth={1.6} />
                  <span>GitHub settings</span>
                </Link>
              </div>
            </div>
          ) : (
            <>
              {activeTab === "pulls" ? (
                <GitHubPrList
                  owner={owner}
                  repo={repo}
                  pullRequests={data?.pullRequests ?? []}
                />
              ) : null}

              {activeTab === "issues" ? (
                <GitHubIssueList
                  owner={owner}
                  repo={repo}
                  defaultBranch={data?.repo?.defaultBranch ?? "main"}
                  issues={data?.issues ?? []}
                />
              ) : null}

              {activeTab === "commits" ? (
                <GitHubCommitList
                  commits={data?.commits ?? []}
                  branches={data?.branches ?? []}
                  activeBranch={activeBranchName}
                  onSelectBranch={handleSelectBranch}
                />
              ) : null}

              {activeTab === "branches" ? (
                <GitHubBranchList
                  owner={owner}
                  repo={repo}
                  branches={data?.branches ?? []}
                  onInspectCommits={handleInspectBranchCommits}
                />
              ) : null}
            </>
          )}
        </div>
      </main>
    </div>
  );
}
