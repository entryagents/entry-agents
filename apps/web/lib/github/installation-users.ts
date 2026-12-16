import "server-only";

import { findUserIdByGitHubAccount } from "@/lib/db/users";
import { mintReadOnlyInstallationToken, revokeInstallationToken } from "./app";

/**
 * Resolve the Entry users who should "own" an automated action for a repo
 * covered by a GitHub App installation.
 *
 * Why collaborators instead of `github_installations`: an installation is
 * owned by a GitHub account (e.g. the `entryagents` user) that may have no
 * Entry account at all. The people who actually use Entry on that repo are
 * its collaborators — e.g. `thirdbase1`, who installed the app and is a
 * collaborator on `entryagents/entry-agents`. Listing collaborators through
 * the installation token gives the authoritative set, works with zero DB
 * rows and zero UI config, and survives GitHub installation sync (which
 * prunes rows for installations the Entry user does not personally own).
 */
export async function resolveEntryUsersForRepoInstallation(params: {
  installationId: number;
  repoOwner: string;
  repoName: string;
}): Promise<string[]> {
  const token = await mintReadOnlyInstallationToken(
    params.installationId,
  ).catch(() => null);
  if (!token) return [];

  try {
    const owner = encodeURIComponent(params.repoOwner);
    const repo = encodeURIComponent(params.repoName);
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/collaborators?per_page=100&affiliation=all`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) return [];
    const collaborators = (await res.json()) as Array<{
      id?: number;
      login?: string;
    }>;
    if (!Array.isArray(collaborators)) return [];

    const userIds = new Set<string>();
    for (const collaborator of collaborators) {
      if (!collaborator?.login && !collaborator?.id) continue;
      // Prefer the numeric GitHub id (stable across renames and immune to
      // duplicate username collisions); login is only a fallback.
      const userId = await findUserIdByGitHubAccount({
        githubUserId: collaborator.id ?? null,
        githubLogin: collaborator.login ?? null,
      }).catch(() => null);
      if (userId) userIds.add(userId);
    }
    return [...userIds];
  } catch {
    return [];
  } finally {
    await revokeInstallationToken(token).catch(() => {});
  }
}
