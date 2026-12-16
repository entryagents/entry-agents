import { and, eq, sql } from "drizzle-orm";
import { db } from "./client";
import { accounts, users } from "./schema";

/**
 * Check if a user exists in the database by ID.
 * Returns true if found, false otherwise. Lightweight query (only fetches the ID).
 */
export async function userExists(userId: string): Promise<boolean> {
  const result = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return result.length > 0;
}

/**
 * Check if a user has admin privileges.
 */
export async function isUserAdmin(userId: string): Promise<boolean> {
  const result = await db
    .select({ isAdmin: users.isAdmin })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return result[0]?.isAdmin === true;
}

/**
 * Resolve the Entry user linked to a GitHub account for webhook attribution.
 *
 * GitHub App installation webhooks identify the installer by numeric GitHub
 * user id (`installation.account.id` for a User account) and login. Better
 * Auth stores that numeric id in `accounts.accountId` (providerId "github")
 * and profiles have historically also written the login as users.username.
 * Match on the numeric account id first (stable across renames), then fall
 * back to the login.
 */
export async function findUserIdByGitHubAccount(params: {
  githubUserId?: number | null;
  githubLogin?: string | null;
}): Promise<string | null> {
  const numericId = params.githubUserId;
  if (typeof numericId === "number" && Number.isFinite(numericId)) {
    const [row] = await db
      .select({ userId: accounts.userId })
      .from(accounts)
      .where(
        and(
          eq(accounts.providerId, "github"),
          eq(accounts.accountId, String(numericId)),
        ),
      )
      .limit(1);
    if (row?.userId) return row.userId;
  }

  const login = params.githubLogin?.trim().toLowerCase();
  if (login) {
    // Only match a user who actually has a GitHub account linked. Usernames
    // are not unique proof of identity — e.g. an unlinked duplicate account
    // named "thirdbase1" exists alongside the real GitHub-linked user.
    const [row] = await db
      .select({ userId: users.id })
      .from(users)
      .innerJoin(
        accounts,
        and(eq(accounts.userId, users.id), eq(accounts.providerId, "github")),
      )
      .where(sql`lower(${users.username}) = ${login}`)
      .limit(1);
    if (row?.userId) return row.userId;
  }

  return null;
}
