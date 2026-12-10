import type { Octokit } from "@octokit/rest";
import { NextResponse } from "next/server";
import { z } from "zod";
import { verifyRepoAccess } from "@/lib/github/access";
import { withScopedInstallationOctokit } from "@/lib/github/app";
import { getUserOctokit } from "@/lib/github/client";
import { getUserConnectedRepos } from "@/lib/github/connected-repos";
import {
  aggregateCheckRunsState,
  extractCommitHeadline,
  normalizePullRequestState,
  type GitHubCheckRollup,
  type RepoOverviewBranch,
  type RepoOverviewCommit,
  type RepoOverviewIssue,
  type RepoOverviewPullRequest,
  type RepoOverviewResponse,
  type RepoOverviewSummary,
} from "@/lib/github/repo-overview";
import { getServerSession } from "@/lib/session/get-server-session";

const repoSlugSchema = z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/);
const branchNameSchema = z.string().min(1).max(200);

const MAX_CHECK_RUN_PRS = 8;

async function fetchRepoOverviewWithOctokit(params: {
  octokit: Octokit;
  owner: string;
  repo: string;
  requestedBranch?: string | null;
}): Promise<{
  repo: RepoOverviewSummary;
  activeBranch: string;
  pullRequests: RepoOverviewPullRequest[];
  issues: RepoOverviewIssue[];
  branches: RepoOverviewBranch[];
  commits: RepoOverviewCommit[];
}> {
  const { octokit, owner, repo, requestedBranch } = params;

  const { data: repoData } = await octokit.rest.repos.get({ owner, repo });
  const defaultBranch = repoData.default_branch || "main";
  const activeBranch = requestedBranch?.trim() || defaultBranch;

  const [pullsRes, issuesRes, branchesRes, commitsRes] = await Promise.all([
    octokit.rest.pulls
      .list({
        owner,
        repo,
        state: "all",
        sort: "updated",
        direction: "desc",
        per_page: 30,
      })
      .catch(() => ({ data: [] })),
    octokit.rest.issues
      .listForRepo({
        owner,
        repo,
        state: "all",
        sort: "updated",
        direction: "desc",
        per_page: 40,
      })
      .catch(() => ({ data: [] })),
    octokit.rest.repos
      .listBranches({
        owner,
        repo,
        per_page: 40,
      })
      .catch(() => ({ data: [] })),
    octokit.rest.repos
      .listCommits({
        owner,
        repo,
        sha: activeBranch,
        per_page: 25,
      })
      .catch(() => ({ data: [] })),
  ]);

  const rawPulls = pullsRes.data;
  const openPrsForChecks = rawPulls
    .filter((pr) => pr.state === "open" && pr.head?.sha)
    .slice(0, MAX_CHECK_RUN_PRS);

  const checkStateBySha = new Map<string, GitHubCheckRollup | null>();
  await Promise.all(
    openPrsForChecks.map(async (pr) => {
      const sha = pr.head.sha;
      try {
        const { data } = await octokit.rest.checks.listForRef({
          owner,
          repo,
          ref: sha,
          per_page: 20,
        });
        checkStateBySha.set(sha, aggregateCheckRunsState(data.check_runs));
      } catch {
        checkStateBySha.set(sha, null);
      }
    }),
  );

  const pullRequests: RepoOverviewPullRequest[] = rawPulls.map((pr) => ({
    number: pr.number,
    title: pr.title,
    state: normalizePullRequestState({
      state: pr.state,
      draft: pr.draft,
      merged_at: pr.merged_at,
    }),
    draft: Boolean(pr.draft),
    htmlUrl: pr.html_url,
    author: pr.user?.login ?? "unknown",
    authorAvatarUrl: pr.user?.avatar_url ?? null,
    headBranch: pr.head?.ref ?? "",
    baseBranch: pr.base?.ref ?? defaultBranch,
    headSha: pr.head?.sha ?? "",
    labels: (pr.labels ?? [])
      .filter((label) => Boolean(label?.name))
      .map((label) => ({
        name: label.name,
        color: label.color ?? "71717a",
      })),
    createdAt: pr.created_at,
    updatedAt: pr.updated_at,
    mergedAt: pr.merged_at ?? null,
    closedAt: pr.closed_at ?? null,
    checkState: pr.head?.sha
      ? (checkStateBySha.get(pr.head.sha) ?? null)
      : null,
  }));

  const issues: RepoOverviewIssue[] = issuesRes.data
    .filter((item) => !item.pull_request)
    .slice(0, 30)
    .map((issue) => ({
      number: issue.number,
      title: issue.title,
      state: issue.state === "closed" ? "closed" : "open",
      htmlUrl: issue.html_url,
      author: issue.user?.login ?? "unknown",
      authorAvatarUrl: issue.user?.avatar_url ?? null,
      labels: (issue.labels ?? [])
        .map((label) => {
          if (typeof label === "string") {
            return { name: label, color: "71717a" };
          }
          return label?.name
            ? { name: label.name, color: label.color ?? "71717a" }
            : null;
        })
        .filter((l): l is { name: string; color: string } => l !== null),
      comments: issue.comments ?? 0,
      createdAt: issue.created_at,
      updatedAt: issue.updated_at,
    }));

  const branches: RepoOverviewBranch[] = branchesRes.data.map((branch) => ({
    name: branch.name,
    sha: branch.commit.sha,
    shortSha: branch.commit.sha.slice(0, 7),
    protected: Boolean(branch.protected),
    isDefault: branch.name === defaultBranch,
  }));

  const commits: RepoOverviewCommit[] = commitsRes.data.map((commit) => ({
    sha: commit.sha,
    shortSha: commit.sha.slice(0, 7),
    message: commit.commit.message,
    headline: extractCommitHeadline(commit.commit.message),
    author: commit.commit.author?.name ?? commit.author?.login ?? "unknown",
    authorLogin: commit.author?.login ?? null,
    authorAvatarUrl: commit.author?.avatar_url ?? null,
    date: commit.commit.author?.date ?? commit.commit.committer?.date ?? null,
    htmlUrl: commit.html_url,
  }));

  const summary: RepoOverviewSummary = {
    owner: repoData.owner?.login ?? owner,
    repo: repoData.name ?? repo,
    fullName: repoData.full_name ?? `${owner}/${repo}`,
    description: repoData.description ?? null,
    private: Boolean(repoData.private),
    defaultBranch,
    htmlUrl: repoData.html_url,
    stars: repoData.stargazers_count ?? 0,
    forks: repoData.forks_count ?? 0,
    openIssuesCount: repoData.open_issues_count ?? 0,
    language: repoData.language ?? null,
    pushedAt: repoData.pushed_at ?? null,
    updatedAt: repoData.updated_at ?? null,
  };

  return {
    repo: summary,
    activeBranch,
    pullRequests,
    issues,
    branches,
    commits,
  };
}

export async function GET(request: Request) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const rawOwner = searchParams.get("owner")?.trim();
  const rawRepo = searchParams.get("repo")?.trim();
  const rawBranch = searchParams.get("branch")?.trim();

  const connectedRepos = await getUserConnectedRepos(session.user.id);

  if (!rawOwner || !rawRepo) {
    const emptyPayload: RepoOverviewResponse = {
      connectedRepos,
      repo: null,
      activeBranch: null,
      pullRequests: [],
      issues: [],
      branches: [],
      commits: [],
      fetchedAt: new Date().toISOString(),
    };
    return NextResponse.json(emptyPayload, {
      headers: { "Cache-Control": "no-store" },
    });
  }

  const parsedOwner = repoSlugSchema.safeParse(rawOwner);
  const parsedRepo = repoSlugSchema.safeParse(rawRepo);
  if (!parsedOwner.success || !parsedRepo.success) {
    return NextResponse.json(
      { error: "Invalid repository owner or name" },
      { status: 400 },
    );
  }

  const parsedBranch = rawBranch ? branchNameSchema.safeParse(rawBranch) : null;
  const requestedBranch = parsedBranch?.success ? parsedBranch.data : null;

  const owner = parsedOwner.data;
  const repo = parsedRepo.data;

  try {
    const access = await verifyRepoAccess({
      userId: session.user.id,
      owner,
      repo,
      requiredUserPermission: "read",
    }).catch(() => null);

    let overview: Awaited<
      ReturnType<typeof fetchRepoOverviewWithOctokit>
    > | null = null;

    if (access?.ok) {
      overview = await withScopedInstallationOctokit({
        installationId: access.installationId,
        repositoryId: access.repositoryId,
        permissions: {
          contents: "read",
          pull_requests: "read",
          issues: "read",
          checks: "read",
          metadata: "read",
        },
        operation: (octokit) =>
          fetchRepoOverviewWithOctokit({
            octokit,
            owner,
            repo,
            requestedBranch,
          }),
      });
    } else {
      const userOctokit = await getUserOctokit(session.user.id);
      if (!userOctokit) {
        return NextResponse.json(
          {
            connectedRepos,
            repo: null,
            activeBranch: null,
            pullRequests: [],
            issues: [],
            branches: [],
            commits: [],
            fetchedAt: new Date().toISOString(),
            error: "Connect GitHub in Settings to inspect this repository.",
          } satisfies RepoOverviewResponse,
          { status: 403, headers: { "Cache-Control": "no-store" } },
        );
      }

      overview = await fetchRepoOverviewWithOctokit({
        octokit: userOctokit,
        owner,
        repo,
        requestedBranch,
      });
    }

    const payload: RepoOverviewResponse = {
      connectedRepos,
      ...overview,
      fetchedAt: new Date().toISOString(),
    };

    return NextResponse.json(payload, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error: unknown) {
    const status =
      error &&
      typeof error === "object" &&
      "status" in error &&
      typeof error.status === "number"
        ? error.status
        : 500;
    const message =
      status === 404 || status === 403
        ? "Repository not found or access denied. Check your GitHub connection in Settings."
        : "Unable to load repository activity from GitHub right now.";
    return NextResponse.json(
      {
        connectedRepos,
        repo: null,
        activeBranch: null,
        pullRequests: [],
        issues: [],
        branches: [],
        commits: [],
        fetchedAt: new Date().toISOString(),
        error: message,
      } satisfies RepoOverviewResponse,
      { status: status === 404 ? 404 : status === 403 ? 403 : 502 },
    );
  }
}
