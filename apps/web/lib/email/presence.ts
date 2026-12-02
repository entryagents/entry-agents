import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { users } from "@/lib/db/schema";

/**
 * Default presence window: if a user's browser sent a visible-tab heartbeat
 * or authenticated request within the last 2 minutes, treat them as actively
 * on the website so we don't send redundant task-finished / run-failed emails.
 */
export const DEFAULT_USER_PRESENCE_WINDOW_MS = 2 * 60 * 1000;

export async function isUserRecentlyActive(
  userId: string,
  windowMs: number = DEFAULT_USER_PRESENCE_WINDOW_MS,
): Promise<boolean> {
  try {
    const [row] = await db
      .select({ lastSeenAt: users.lastSeenAt })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!row?.lastSeenAt) {
      return false;
    }

    return Date.now() - row.lastSeenAt.getTime() <= windowMs;
  } catch {
    return false;
  }
}
