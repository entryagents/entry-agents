import "server-only";
import { and, eq, sql } from "drizzle-orm";
import { auth } from "@/lib/auth/config";
import { db } from "@/lib/db/client";
import { accounts } from "@/lib/db/schema";
import { createVercelTokenAttemptGate } from "./token-attempt-gate";

export interface UserVercelAuthInfo {
  token: string;
  expiresAt: number;
  externalId: string;
}

async function getVercelAccount(userId: string) {
  const [row] = await db
    .select({
      id: accounts.id,
      externalId: accounts.accountId,
      updatedAt: accounts.updatedAt,
      accessTokenExpiresAt: accounts.accessTokenExpiresAt,
      refreshTokenExpiresAt: accounts.refreshTokenExpiresAt,
      // Presence bits only: never retrieve/decrypt the credentials to decide
      // whether a tool may be advertised.
      hasAccessToken: sql<boolean>`coalesce(length(${accounts.accessToken}), 0) > 0`,
      hasRefreshToken: sql<boolean>`coalesce(length(${accounts.refreshToken}), 0) > 0`,
    })
    .from(accounts)
    .where(and(eq(accounts.userId, userId), eq(accounts.providerId, "vercel")))
    .limit(1);
  return row ?? null;
}

const tokenGate = createVercelTokenAttemptGate<UserVercelAuthInfo>({
  onFailure: () =>
    console.warn(
      "[vercel-auth] Unable to obtain a valid access token; automatic retry temporarily paused.",
    ),
});

async function loadVercelAuthInfo(
  userId: string,
  operation: "get" | "refresh",
): Promise<UserVercelAuthInfo | null> {
  const account = await getVercelAccount(userId);
  if (!account) return null;
  // The internal Better Auth row ID, never the provider's external ID.
  const accountVersion = `${account.id}:${account.updatedAt.getTime()}`;
  return tokenGate.run(accountVersion, operation, async () => {
    const now = Date.now();
    // A known-expired refresh credential cannot rescue an expired access
    // credential. Avoid predictable provider failures until the account
    // is relinked; valid access tokens remain usable.
    if (
      account.refreshTokenExpiresAt &&
      account.refreshTokenExpiresAt.getTime() <= now &&
      (operation === "refresh" ||
        (account.accessTokenExpiresAt &&
          account.accessTokenExpiresAt.getTime() <= now))
    )
      return null;

    let result =
      operation === "refresh"
        ? await auth.api.refreshToken({
            body: { accountId: account.id, userId },
          })
        : await auth.api.getAccessToken({
            body: { accountId: account.id, userId },
          });
    const expiry = (value: typeof result): number =>
      value?.accessTokenExpiresAt
        ? Math.floor(new Date(value.accessTokenExpiresAt).getTime() / 1000)
        : Math.floor(now / 1000) + 3600;
    const usable = (value: typeof result): boolean =>
      Boolean(value?.accessToken) &&
      Number.isFinite(expiry(value)) &&
      expiry(value) > Math.floor(Date.now() / 1000);
    // If the adapter returned an empty/stale token instead of throwing,
    // perform a single explicit refresh. A thrown get (including failed
    // proactive refresh) is handled by the gate and not retried.
    if (operation === "get" && !usable(result)) {
      result = await auth.api.refreshToken({
        body: { accountId: account.id, userId },
      });
    }
    if (!result?.accessToken || !usable(result)) return null;
    const expiresAt = expiry(result);
    return {
      token: result.accessToken,
      expiresAt,
      externalId: account.externalId,
    };
  });
}

/**
 * Cheap existence check for whether this user has a linked Vercel
 * account -- a single indexed row lookup, no live token fetch/refresh.
 * This is a link-status check, not credential or tool eligibility.
 * Native agent tools instead use canAttemptVercelToolAuth.
 */
export async function hasVercelAccountLinked(userId: string): Promise<boolean> {
  try {
    return (await getVercelAccount(userId)) !== null;
  } catch (error) {
    console.error("Error checking Vercel account link:", error);
    return false;
  }
}

/**
 * Cheap, conservative eligibility check for advertising native tools.
 * A linked database row alone doesn't establish even the possibility of
 * authenticating. Missing/known-expired credentials must fail closed.
 * Unknown expiry remains attemptable; actual token validity is checked
 * immediately before execution by the existing bounded OAuth broker.
 */
export async function canAttemptVercelToolAuth(
  userId: string,
): Promise<boolean> {
  try {
    const row = await getVercelAccount(userId);
    if (!row) return false;
    const now = Date.now();
    const notKnownExpired = (expiresAt: Date | null) =>
      expiresAt === null || expiresAt.getTime() > now;
    return (
      (row.hasAccessToken && notKnownExpired(row.accessTokenExpiresAt)) ||
      (row.hasRefreshToken && notKnownExpired(row.refreshTokenExpiresAt))
    );
  } catch {
    return false;
  }
}

/**
 * Get a valid Vercel access token plus CLI-relevant metadata for the given user.
 * better-auth auto-refreshes expired tokens via stored refresh token.
 */
export async function getUserVercelAuthInfo(
  userId: string,
): Promise<UserVercelAuthInfo | null> {
  try {
    return await loadVercelAuthInfo(userId, "get");
  } catch {
    // Database/adapter failure is not a provider credential diagnosis.
    return null;
  }
}

/**
 * Force-refresh the user's Vercel OAuth access token via the stored
 * refresh token (see vercelTokenRefreshPlugin in lib/auth/config.ts) and
 * return the new access token, or null if no refresh is possible (no
 * linked account, no refresh token, or Vercel rejected the refresh).
 *
 * Used as a one-shot retry by vercel_cli / vercel_api when Vercel answers
 * 401/403 "invalid token" -- e.g. the token was revoked server-side or our
 * stored expiry was wrong, so the proactive expiry check didn't fire.
 */
export async function refreshUserVercelToken(
  userId: string,
): Promise<string | null> {
  try {
    return (await loadVercelAuthInfo(userId, "refresh"))?.token ?? null;
  } catch {
    return null;
  }
}

/**
 * True when a Vercel API status / CLI output indicates the presented
 * credentials were rejected (expired, revoked, or malformed token).
 */
export function isVercelAuthFailure(input: {
  status?: number;
  text?: string;
}): boolean {
  if (input.status !== undefined && input.status >= 200 && input.status < 400) {
    return false;
  }
  if (input.status === 401 || input.status === 403) {
    if (input.status === 401) return true;
    // 403 is also used for genuine permission errors -- only treat it as an
    // auth failure when the body mentions the token.
    return /token|credential|authenticat/i.test(input.text ?? "");
  }
  const text = input.text ?? "";
  return /invalid[_ ]?token|token is not valid|not authorized|invalid credentials|token has expired|expired token|the specified token|forbidden.*token|authentication (?:failed|required)|not logged in/i.test(
    text,
  );
}

/**
 * Get a valid Vercel access token for the given user.
 */
export async function getUserVercelToken(
  userId: string,
): Promise<string | null> {
  return (await getUserVercelAuthInfo(userId))?.token ?? null;
}
