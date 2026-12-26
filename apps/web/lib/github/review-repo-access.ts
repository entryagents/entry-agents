import { verifyRepoAccess } from "./access";
import {
  getAppJwt,
  mintReadOnlyInstallationToken,
  mintInstallationToken,
  revokeInstallationToken,
} from "./app";

type ReviewRepo = { userId: string; repoOwner: string; repoName: string };
type ReviewAccess = { installationId: number; repositoryId: number };

/** A missing DB installation row can be repaired from GitHub, but ONLY
 * once the connected user has proven repository write access. */
export async function verifyReviewRepoAccess(
  params: ReviewRepo,
  signal?: AbortSignal,
): Promise<ReviewAccess | null> {
  const access = await verifyRepoAccess({
    userId: params.userId,
    owner: params.repoOwner,
    repo: params.repoName,
    requiredUserPermission: "write",
    ...(signal ? { signal } : {}),
  }).catch(() => null);
  if (signal?.aborted) return null;
  if (!access) return null;
  if (access.ok)
    return {
      installationId: access.installationId,
      repositoryId: access.repositoryId,
    };
  if (access.reason !== "no_installation") return null;
  return discoverRepoInstallation(params, signal).catch(() => null);
}

type ReviewPullRequest = {
  sha: string;
  draft?: boolean;
  baseSha?: string;
  branch: string;
  repoOwner: string;
  repoName: string;
};

export async function getReviewPullRequest(params: {
  token: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
}): Promise<ReviewPullRequest | null> {
  const res = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(params.repoOwner)}/${encodeURIComponent(params.repoName)}/pulls/${params.prNumber}`,
    {
      headers: {
        Authorization: `Bearer ${params.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(10000),
    },
  ).catch(() => null);
  if (!res?.ok) return null;
  const data = (await res.json().catch(() => null)) as {
    state?: string;
    draft?: boolean;
    base?: { sha?: string };
    head?: {
      sha?: string;
      ref?: string;
      repo?: { name?: string; owner?: { login?: string } };
    };
  } | null;
  const sha = data?.head?.sha;
  if (
    data?.state !== "open" ||
    typeof sha !== "string" ||
    !/^[a-f0-9]{40}$/i.test(sha)
  )
    return null;
  return {
    sha,
    ...(typeof data.draft === "boolean" ? { draft: data.draft } : {}),
    ...(typeof data.base?.sha === "string" &&
    /^[a-f0-9]{40}$/i.test(data.base.sha)
      ? { baseSha: data.base.sha }
      : {}),
    branch: typeof data.head?.ref === "string" ? data.head.ref : "",
    repoOwner:
      typeof data.head?.repo?.owner?.login === "string"
        ? data.head.repo.owner.login
        : "",
    repoName:
      typeof data.head?.repo?.name === "string" ? data.head.repo.name : "",
  };
}

export async function getReviewPullRequestHead(params: {
  token: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
}): Promise<string | null> {
  return (await getReviewPullRequest(params))?.sha ?? null;
}

export async function resolveReviewFixPullRequest(
  params: ReviewRepo & { prNumber: number },
  access: ReviewAccess,
): Promise<ReviewPullRequest | null> {
  const scoped = await mintInstallationToken({
    installationId: access.installationId,
    repositoryIds: [access.repositoryId],
    permissions: { pull_requests: "read" },
  }).catch(() => null);
  if (!scoped?.token) return null;
  try {
    return await getReviewPullRequest({ ...params, token: scoped.token });
  } finally {
    await revokeInstallationToken(scoped.token).catch(() => {});
  }
}

export async function resolveReviewHead(
  params: ReviewRepo & { prNumber: number },
  access: ReviewAccess,
): Promise<string | null> {
  return (await resolveReviewFixPullRequest(params, access))?.sha ?? null;
}

/**
 * Ask GitHub which App installation covers `owner/repo`, then resolve the repo
 * id through a metadata-only installation token. Works with no DB rows — the
 * GitHub App API is the source of truth for installations.
 */
async function discoverRepoInstallation(
  params: { repoOwner: string; repoName: string },
  signal?: AbortSignal,
): Promise<{ installationId: number; repositoryId: number } | null> {
  const appJwt = await getAppJwt().catch(() => null);
  if (!appJwt || signal?.aborted) return null;

  const owner = encodeURIComponent(params.repoOwner);
  const repo = encodeURIComponent(params.repoName);
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/installation`,
    {
      headers: {
        Authorization: `Bearer ${appJwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.any([
        AbortSignal.timeout(10_000),
        ...(signal ? [signal] : []),
      ]),
    },
  );
  if (!res.ok) return null;
  const installation = (await res.json()) as { id?: number };
  if (typeof installation.id !== "number") return null;

  if (signal?.aborted) return null;
  const readToken = await mintReadOnlyInstallationToken(
    installation.id,
    signal,
  ).catch(() => null);
  if (!readToken) return null;
  try {
    signal?.throwIfAborted();
    const repoRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}`,
      {
        headers: {
          Authorization: `Bearer ${readToken}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.any([
          AbortSignal.timeout(10_000),
          ...(signal ? [signal] : []),
        ]),
      },
    );
    if (!repoRes.ok) return null;
    const repoData = (await repoRes.json()) as { id?: number };
    if (typeof repoData.id !== "number") return null;
    return {
      installationId: installation.id,
      repositoryId: repoData.id,
    };
  } finally {
    await revokeInstallationToken(
      readToken,
      signal ? AbortSignal.timeout(10_000) : undefined,
    ).catch(() => {});
  }
}
