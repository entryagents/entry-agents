import type { LinkedPrReview } from "./review-history";

export type GitHubPrState = "open" | "draft" | "merged" | "closed";
export type GitHubIssueState = "open" | "closed";
export type GitHubCheckRollup = "success" | "failure" | "pending" | "neutral";

export interface GitHubLabel {
  name: string;
  color: string;
}

export interface RepoOverviewSummary {
  owner: string;
  repo: string;
  fullName: string;
  description: string | null;
  private: boolean;
  defaultBranch: string;
  htmlUrl: string;
  stars: number;
  forks: number;
  openIssuesCount: number;
  language: string | null;
  pushedAt: string | null;
  updatedAt: string | null;
}

export interface RepoOverviewPullRequest {
  number: number;
  title: string;
  state: GitHubPrState;
  draft: boolean;
  htmlUrl: string;
  author: string;
  authorAvatarUrl: string | null;
  headBranch: string;
  baseBranch: string;
  headSha: string;
  labels: GitHubLabel[];
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  checkState: GitHubCheckRollup | null;
  linkedChatUrl?: string | null;
  latestReview?: LinkedPrReview | null;
}

export interface RepoOverviewIssue {
  number: number;
  title: string;
  state: GitHubIssueState;
  htmlUrl: string;
  author: string;
  authorAvatarUrl: string | null;
  labels: GitHubLabel[];
  comments: number;
  createdAt: string;
  updatedAt: string;
}

export interface RepoOverviewBranch {
  name: string;
  sha: string;
  shortSha: string;
  protected: boolean;
  isDefault: boolean;
}

export interface RepoOverviewCommit {
  sha: string;
  shortSha: string;
  message: string;
  headline: string;
  author: string;
  authorLogin: string | null;
  authorAvatarUrl: string | null;
  date: string | null;
  htmlUrl: string;
}

export interface ConnectedRepoItem {
  owner: string;
  repo: string;
  fullName: string;
  defaultBranch?: string | null;
  activeChatCount: number;
  lastActivityAt?: string | null;
}

export interface RepoOverviewResponse {
  connectedRepos: ConnectedRepoItem[];
  repo: RepoOverviewSummary | null;
  activeBranch: string | null;
  pullRequests: RepoOverviewPullRequest[];
  issues: RepoOverviewIssue[];
  branches: RepoOverviewBranch[];
  commits: RepoOverviewCommit[];
  fetchedAt: string;
  error?: string;
}

export function normalizePullRequestState(pr: {
  state?: string | null;
  draft?: boolean | null;
  merged?: boolean | null;
  merged_at?: string | null;
}): GitHubPrState {
  if (pr.merged || pr.merged_at) {
    return "merged";
  }
  if (pr.state === "closed") {
    return "closed";
  }
  if (pr.draft) {
    return "draft";
  }
  return "open";
}

export function aggregateCheckRunsState(
  runs: ReadonlyArray<{
    status?: string | null;
    conclusion?: string | null;
  }>,
): GitHubCheckRollup | null {
  if (runs.length === 0) {
    return null;
  }

  let hasPending = false;
  let hasSuccess = false;

  for (const run of runs) {
    if (run.status !== "completed") {
      hasPending = true;
      continue;
    }
    const conclusion = run.conclusion ?? "";
    if (
      conclusion === "failure" ||
      conclusion === "timed_out" ||
      conclusion === "cancelled" ||
      conclusion === "action_required" ||
      conclusion === "startup_failure"
    ) {
      return "failure";
    }
    if (conclusion === "success") {
      hasSuccess = true;
    }
  }

  if (hasPending) {
    return "pending";
  }
  if (hasSuccess) {
    return "success";
  }
  return "neutral";
}

export function extractCommitHeadline(message: string): string {
  const firstLine = message.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return firstLine || "(no commit message)";
}

export function formatRelativeTimeShort(
  isoDate: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!isoDate) {
    return "—";
  }
  const timestamp = Date.parse(isoDate);
  if (!Number.isFinite(timestamp)) {
    return "—";
  }
  const diffSec = Math.max(0, Math.floor((nowMs - timestamp) / 1000));
  if (diffSec < 45) {
    return "just now";
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin}m ago`;
  }
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) {
    return `${diffHr}h ago`;
  }
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) {
    return `${diffDay}d ago`;
  }
  const date = new Date(timestamp);
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const month = months[date.getUTCMonth()] ?? "";
  const day = date.getUTCDate();
  const sameYear = date.getUTCFullYear() === new Date(nowMs).getUTCFullYear();
  return sameYear
    ? `${month} ${day}`
    : `${month} ${day}, ${date.getUTCFullYear()}`;
}

export function dedupeConnectedRepos(
  entries: ReadonlyArray<{
    owner?: string | null;
    repo?: string | null;
    defaultBranch?: string | null;
    activeChatCount?: number;
    lastActivityAt?: string | Date | null;
  }>,
): ConnectedRepoItem[] {
  const byKey = new Map<string, ConnectedRepoItem>();

  for (const entry of entries) {
    const owner = entry.owner?.trim();
    const repo = entry.repo?.trim();
    if (!owner || !repo) {
      continue;
    }

    const key = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
    const activityIso =
      entry.lastActivityAt instanceof Date
        ? entry.lastActivityAt.toISOString()
        : (entry.lastActivityAt ?? null);
    const existing = byKey.get(key);

    if (!existing) {
      byKey.set(key, {
        owner,
        repo,
        fullName: `${owner}/${repo}`,
        defaultBranch: entry.defaultBranch ?? null,
        activeChatCount: entry.activeChatCount ?? 0,
        lastActivityAt: activityIso,
      });
      continue;
    }

    existing.activeChatCount += entry.activeChatCount ?? 0;
    if (!existing.defaultBranch && entry.defaultBranch) {
      existing.defaultBranch = entry.defaultBranch;
    }
    if (activityIso) {
      const existingMs = existing.lastActivityAt
        ? Date.parse(existing.lastActivityAt)
        : 0;
      const candidateMs = Date.parse(activityIso);
      if (
        Number.isFinite(candidateMs) &&
        (!Number.isFinite(existingMs) || candidateMs > existingMs)
      ) {
        existing.lastActivityAt = activityIso;
      }
    }
  }

  return Array.from(byKey.values()).sort((a, b) => {
    const aMs = a.lastActivityAt ? Date.parse(a.lastActivityAt) : 0;
    const bMs = b.lastActivityAt ? Date.parse(b.lastActivityAt) : 0;
    if (aMs !== bMs) {
      return bMs - aMs;
    }
    if (a.activeChatCount !== b.activeChatCount) {
      return b.activeChatCount - a.activeChatCount;
    }
    return a.fullName.localeCompare(b.fullName);
  });
}

export function buildChatLinkForRepo(params: {
  owner: string;
  repo: string;
  branch?: string | null;
  prompt?: string | null;
}): string {
  const query = new URLSearchParams({
    repoOwner: params.owner,
    repoName: params.repo,
  });
  const branch = params.branch?.trim();
  if (branch) {
    query.set("branch", branch);
  }
  const prompt = params.prompt?.trim();
  if (prompt) {
    query.set("prompt", prompt);
  }
  return `/chats?${query.toString()}`;
}

export function sanitizeHexColor(raw: string | null | undefined): string {
  if (!raw) {
    return "#71717a";
  }
  const clean = raw.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(clean) || /^[0-9a-fA-F]{3}$/.test(clean)) {
    return `#${clean}`;
  }
  return "#71717a";
}
