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
 * Policy: repo OWNER always passes (cheap short-circuit); everyone else is
 * checked against GitHub's authoritative `collaborators/{login}/permission`
 * endpoint and must have triage or higher (`admin` / `maintain` / `write` /
 * `triage`). We deliberately do NOT short-circuit on MEMBER/COLLABORATOR:
 * read-only org members and read-only outside collaborators have those
 * associations too.
 */
export async function canTriggerReview(params: {
  installationId?: number | null;
  repoOwner: string;
  repoName: string;
  githubLogin?: string | null;
  authorAssociation?: string | null;
}): Promise<boolean> {
  const association = (params.authorAssociation ?? "").toUpperCase();
  // Cheap reject before any token mint: these associations never have triage+.
  if (
    association === "NONE" ||
    association === "CONTRIBUTOR" ||
    association === "FIRST_TIME_CONTRIBUTOR" ||
    association === "FIRST_TIMER"
  ) {
    return false;
  }
  const login = params.githubLogin?.trim();
  // Shared preconditions for every path: we need a sender login and the
  // installation that scopes the check.
  if (!login || !params.installationId) return false;
  if (association === "OWNER") {
    return true;
  }

  const token = await mintReadOnlyInstallationToken(
    params.installationId,
  ).catch((err) => {
    console.warn(
      "[github/review-permission] Could not mint read-only installation token",
      err instanceof Error ? err.message : err,
    );
    return null;
  });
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
    if (!res.ok) {
      // Distinguish a transient verification failure from a real denial so
      // production issues are diagnosable (no token values logged).
      console.warn(
        "[github/review-permission] collaborator permission check failed",
        { status: res.status, repo: params.repoName, owner: params.repoOwner },
      );
      return false;
    }
    const data = (await res.json()) as {
      permission?: string;
      role_name?: string;
    };
    // GitHub maps `maintain` -> write and `triage` -> read in the legacy
    // `permission` field; `role_name` carries the actual assigned role.
    const role = (data.role_name ?? "").trim().toLowerCase();
    if (
      role === "admin" ||
      role === "maintain" ||
      role === "write" ||
      role === "triage"
    ) {
      return true;
    }
    if (role.length > 0) return false;
    // No role_name (custom/legacy response): fall back to base permissions.
    // The legacy `permission` field only ever carries admin/write/read/none
    // (maintain maps to write, triage maps to read) - check only those.
    const perm = (data.permission ?? "").trim().toLowerCase();
    return perm === "admin" || perm === "write";
  } catch (err) {
    console.warn(
      "[github/review-permission] collaborator permission check threw",
      err instanceof Error ? err.message : err,
    );
    return false;
  } finally {
    await revokeInstallationToken(token).catch(() => {});
  }
}
