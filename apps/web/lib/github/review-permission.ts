import "server-only";

import { mintReadOnlyInstallationToken, revokeInstallationToken } from "./app";

/**
 * Can this GitHub user trigger an automated review on this repo?
 *
 * The bot posts as `entry-agents[bot]` and runs are billed to the Entry
 * account the installation resolves to (`github_installations` or repo
 * collaborators). On a public repo anyone can comment — so a mention gate
 * MUST check that the commenter actually has standing on the repo, otherwise
 * a stranger can burn the owner's credits and spam the PR.
 *
 * Allowed: repo owner/member/collaborator OR triage+ permission. GitHub's
 * `collaborators/{login}/permission` is authoritative (admin/maintain/write/
 * triage/read/none); `comment.author_association` is a cheap first check.
 */
export async function canTriggerReview(params: {
  installationId?: number | null;
  repoOwner: string;
  repoName: string;
  githubLogin?: string | null;
  authorAssociation?: string | null;
}): Promise<boolean> {
  const association = (params.authorAssociation ?? "").toUpperCase();
  if (
    association === "OWNER" ||
    association === "MEMBER" ||
    association === "COLLABORATOR"
  ) {
    return true;
  }

  const login = params.githubLogin?.trim();
  if (!login || !params.installationId) return false;

  const token = await mintReadOnlyInstallationToken(
    params.installationId,
  ).catch(() => null);
  if (!token) return false;

  try {
    const owner = encodeURIComponent(params.repoOwner);
    const repo = encodeURIComponent(params.repoName);
    const user = encodeURIComponent(login);
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/collaborators/${user}/permission`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) return false;
    const data = (await res.json()) as { permission?: string };
    return (
      data.permission === "admin" ||
      data.permission === "maintain" ||
      data.permission === "write" ||
      data.permission === "triage"
    );
  } catch {
    return false;
  } finally {
    await revokeInstallationToken(token).catch(() => {});
  }
}
