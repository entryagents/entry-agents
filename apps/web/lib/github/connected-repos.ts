import "server-only";
import { getLastRepoByUserId } from "@/lib/db/last-repo";
import { getProjectsByUserId } from "@/lib/db/projects";
import { getSessionsWithUnreadByUserId } from "@/lib/db/sessions";
import { dedupeConnectedRepos, type ConnectedRepoItem } from "./repo-overview";

export async function getUserConnectedRepos(
  userId: string,
): Promise<ConnectedRepoItem[]> {
  const [projects, sessions, lastRepo] = await Promise.all([
    getProjectsByUserId(userId).catch(() => []),
    getSessionsWithUnreadByUserId(userId, {
      status: "active",
      excludeDesktop: true,
    }).catch(() => []),
    getLastRepoByUserId(userId).catch(() => null),
  ]);

  const entries: Array<{
    owner?: string | null;
    repo?: string | null;
    defaultBranch?: string | null;
    activeChatCount?: number;
    lastActivityAt?: string | Date | null;
  }> = [];

  for (const project of projects) {
    if (project.repoOwner && project.repoName) {
      entries.push({
        owner: project.repoOwner,
        repo: project.repoName,
        defaultBranch: project.defaultBranch ?? null,
        activeChatCount: 0,
        lastActivityAt: project.updatedAt ?? project.createdAt ?? null,
      });
    }
  }

  for (const session of sessions) {
    if (session.repoOwner && session.repoName) {
      entries.push({
        owner: session.repoOwner,
        repo: session.repoName,
        activeChatCount: 1,
        lastActivityAt: session.lastActivityAt ?? session.createdAt ?? null,
      });
    }
  }

  if (lastRepo?.owner && lastRepo?.repo) {
    entries.push({
      owner: lastRepo.owner,
      repo: lastRepo.repo,
      activeChatCount: 0,
      lastActivityAt: null,
    });
  }

  return dedupeConnectedRepos(entries);
}
