import { and, eq } from "drizzle-orm";
import { auth } from "@/lib/auth/config";
import { db } from "@/lib/db/client";
import { accounts as accountsTable } from "@/lib/db/schema";
import { getServerSession } from "@/lib/session/get-server-session";
import { getUserVercelToken, refreshUserVercelToken } from "@/lib/vercel/token";

export interface LinkedAccountDetail {
  id: string;
  providerId: string;
  accountId: string;
  username: string | null;
  email: string | null;
  name: string | null;
  avatarUrl: string | null;
  tokenExpired: boolean;
}

export interface AuthAccountsResponse {
  providers: string[];
  accounts: LinkedAccountDetail[];
}

function decodeJwtPayload(
  token: string | null | undefined,
): Record<string, unknown> | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const base64 = parts[1].replaceAll("-", "+").replaceAll("_", "/");
    const pad =
      base64.length % 4 === 0 ? "" : "=".repeat(4 - (base64.length % 4));
    const json = Buffer.from(base64 + pad, "base64").toString("utf8");
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function buildVercelAvatarUrl(
  avatarHash: string | null | undefined,
  username: string | null | undefined,
): string | null {
  if (avatarHash) {
    if (avatarHash.startsWith("http")) {
      return avatarHash;
    }
    return `https://vercel.com/api/www/avatar/${encodeURIComponent(avatarHash)}?s=64`;
  }
  if (username) {
    return `https://avatar.vercel.sh/${encodeURIComponent(username)}?size=64`;
  }
  return null;
}

async function fetchVercelIdentity(
  userId: string,
  dbRow?: {
    idToken: string | null;
    accessTokenExpiresAt: Date | null;
  },
): Promise<{
  username: string | null;
  email: string | null;
  name: string | null;
  avatarUrl: string | null;
  tokenExpired: boolean;
}> {
  const claims = decodeJwtPayload(dbRow?.idToken);
  const fallbackUsername =
    typeof claims?.preferred_username === "string"
      ? claims.preferred_username
      : null;
  const fallbackEmail = typeof claims?.email === "string" ? claims.email : null;
  const fallbackName = typeof claims?.name === "string" ? claims.name : null;
  const fallbackPicture =
    typeof claims?.picture === "string" && claims.picture.startsWith("http")
      ? claims.picture
      : null;

  const hasValidAccessWindow =
    dbRow?.accessTokenExpiresAt != null &&
    dbRow.accessTokenExpiresAt.getTime() > Date.now();

  let token =
    (await getUserVercelToken(userId)) ??
    (await refreshUserVercelToken(userId));
  if (!token) {
    return {
      username: fallbackUsername,
      email: fallbackEmail,
      name: fallbackName,
      avatarUrl:
        fallbackPicture ?? buildVercelAvatarUrl(null, fallbackUsername),
      tokenExpired: true,
    };
  }

  const call = (bearer: string) =>
    fetch("https://api.vercel.com/v2/user", {
      headers: { Authorization: `Bearer ${bearer}` },
      cache: "no-store",
    });

  let res = await call(token).catch(() => null);
  if (res?.status === 401 || res?.status === 403) {
    const refreshed = await refreshUserVercelToken(userId);
    if (refreshed) {
      token = refreshed;
      res = await call(token).catch(() => null);
    }
  }

  if (!res?.ok) {
    // Vercel OIDC tokens without REST user:read scope return 403 even while valid.
    // Only mark expired when unauthorized (401) or the token window has elapsed.
    const isActuallyExpired =
      res?.status === 401 || (!hasValidAccessWindow && res?.status === 403);
    return {
      username: fallbackUsername,
      email: fallbackEmail,
      name: fallbackName,
      avatarUrl:
        fallbackPicture ?? buildVercelAvatarUrl(null, fallbackUsername),
      tokenExpired: isActuallyExpired,
    };
  }

  const data = (await res.json().catch(() => null)) as {
    user?: {
      username?: string;
      email?: string;
      name?: string;
      avatar?: string;
    };
  } | null;

  const u = data?.user;
  const username =
    (typeof u?.username === "string" && u.username) || fallbackUsername;
  const email = (typeof u?.email === "string" && u.email) || fallbackEmail;
  const name = (typeof u?.name === "string" && u.name) || fallbackName;
  const avatarHash =
    typeof u?.avatar === "string" && u.avatar ? u.avatar : null;

  return {
    username,
    email,
    name,
    avatarUrl:
      buildVercelAvatarUrl(avatarHash, username) ?? fallbackPicture ?? null,
    tokenExpired: false,
  };
}

async function fetchGoogleUserInfo(
  accessToken: string | null | undefined,
): Promise<{
  email: string | null;
  name: string | null;
  picture: string | null;
} | null> {
  if (!accessToken) return null;
  try {
    const res = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: "no-store",
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as {
      email?: string;
      name?: string;
      picture?: string;
    } | null;
    return {
      email: typeof data?.email === "string" ? data.email : null,
      name: typeof data?.name === "string" ? data.name : null,
      picture: typeof data?.picture === "string" ? data.picture : null,
    };
  } catch {
    return null;
  }
}

export async function GET(request: Request) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return Response.json(
      { error: "Not authenticated", providers: [], accounts: [] },
      { status: 401 },
    );
  }

  try {
    const [listedAccounts, dbRows] = await Promise.all([
      auth.api.listUserAccounts({ headers: request.headers }),
      db
        .select({
          id: accountsTable.id,
          providerId: accountsTable.providerId,
          accountId: accountsTable.accountId,
          idToken: accountsTable.idToken,
          accessToken: accountsTable.accessToken,
          accessTokenExpiresAt: accountsTable.accessTokenExpiresAt,
        })
        .from(accountsTable)
        .where(eq(accountsTable.userId, session.user.id)),
    ]);

    const rowByProvider = new Map(dbRows.map((r) => [r.providerId, r]));

    const details: LinkedAccountDetail[] = await Promise.all(
      listedAccounts.map(async (account) => {
        const dbRow = rowByProvider.get(account.providerId);

        if (account.providerId === "vercel") {
          const id = await fetchVercelIdentity(session.user.id, dbRow);
          return {
            id: account.id,
            providerId: account.providerId,
            accountId: account.accountId,
            username: id.username,
            email: id.email,
            name: id.name,
            avatarUrl: id.avatarUrl,
            tokenExpired: id.tokenExpired,
          };
        }

        if (account.providerId === "google") {
          const claims = decodeJwtPayload(dbRow?.idToken);
          let email =
            (typeof claims?.email === "string" && claims.email) || null;
          let name = (typeof claims?.name === "string" && claims.name) || null;
          let avatarUrl =
            (typeof claims?.picture === "string" && claims.picture) || null;

          if (!avatarUrl && dbRow?.accessToken) {
            const info = await fetchGoogleUserInfo(dbRow.accessToken);
            if (info) {
              avatarUrl = info.picture ?? avatarUrl;
              email = email ?? info.email;
              name = name ?? info.name;
            }
          }

          if (
            !avatarUrl &&
            session.user.avatar?.includes("googleusercontent.com")
          ) {
            avatarUrl = session.user.avatar;
          }

          email = email ?? session.user.email ?? null;
          name = name ?? session.user.name ?? null;

          return {
            id: account.id,
            providerId: account.providerId,
            accountId: account.accountId,
            username: email,
            email,
            name,
            avatarUrl,
            tokenExpired: false,
          };
        }

        return {
          id: account.id,
          providerId: account.providerId,
          accountId: account.accountId,
          username: null,
          email: null,
          name: null,
          avatarUrl: null,
          tokenExpired: false,
        };
      }),
    );

    return Response.json({
      providers: listedAccounts.map((a) => a.providerId),
      accounts: details,
    } satisfies AuthAccountsResponse);
  } catch (error) {
    console.error("Failed to list user accounts:", error);
    return Response.json(
      { error: "Failed to load linked accounts", providers: [], accounts: [] },
      { status: 500 },
    );
  }
}

const VERCEL_REVOKE_ENDPOINT =
  "https://api.vercel.com/login/oauth/token/revoke";
const GOOGLE_REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";
const DISCONNECTABLE_PROVIDERS = new Set(["vercel", "google"]);

async function revokeRemoteOAuthToken(
  providerId: "vercel" | "google",
  token: string,
): Promise<boolean> {
  try {
    if (providerId === "vercel") {
      const clientId = process.env.NEXT_PUBLIC_VERCEL_APP_CLIENT_ID ?? "";
      const clientSecret = process.env.VERCEL_APP_CLIENT_SECRET ?? "";
      const body = new URLSearchParams({
        token,
        ...(clientId ? { client_id: clientId } : {}),
        ...(clientSecret ? { client_secret: clientSecret } : {}),
      });
      const res = await fetch(VERCEL_REVOKE_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body,
        cache: "no-store",
        signal: AbortSignal.timeout(8_000),
      });
      return res.ok;
    }

    const body = new URLSearchParams({ token });
    const res = await fetch(GOOGLE_REVOKE_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    return res.ok;
  } catch (err) {
    console.warn(`[auth] Failed to revoke ${providerId} token remotely:`, err);
    return false;
  }
}

/**
 * Disconnects a linked OAuth provider (Vercel or Google):
 * 1. Ensures the user keeps at least one sign-in method.
 * 2. Revokes the OAuth token remotely at Vercel (`/login/oauth/token/revoke`)
 *    or Google (`oauth2.googleapis.com/revoke`).
 * 3. Permanently deletes the account row from Better Auth's `account` table.
 */
export async function DELETE(req: Request) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(req.url);
  let providerId = url.searchParams.get("providerId")?.trim().toLowerCase();
  if (!providerId) {
    try {
      const body = (await req.json()) as { providerId?: string };
      providerId = body.providerId?.trim().toLowerCase();
    } catch {
      // ignore empty body
    }
  }

  if (!providerId || !DISCONNECTABLE_PROVIDERS.has(providerId)) {
    return Response.json(
      { error: "Invalid or unsupported providerId" },
      { status: 400 },
    );
  }

  const userId = session.user.id;
  const userAccounts = await db
    .select({
      id: accountsTable.id,
      providerId: accountsTable.providerId,
      accountId: accountsTable.accountId,
    })
    .from(accountsTable)
    .where(eq(accountsTable.userId, userId));

  const targetAccounts = userAccounts.filter(
    (a) => a.providerId === providerId,
  );
  if (targetAccounts.length === 0) {
    return Response.json({ ok: true, revoked: false, deletedCount: 0 });
  }

  const remainingProviders = new Set(
    userAccounts
      .filter((a) => a.providerId !== providerId)
      .map((a) => a.providerId),
  );
  if (remainingProviders.size === 0) {
    return Response.json(
      {
        error:
          "Link another sign-in provider before disconnecting your only sign-in method.",
      },
      { status: 400 },
    );
  }

  // Best-effort remote OAuth token revocation before deleting the DB row.
  let revoked = false;
  try {
    const primaryTarget = targetAccounts[0];
    const tokenResult = primaryTarget
      ? await auth.api
          .getAccessToken({
            headers: req.headers,
            body: { accountId: primaryTarget.id, userId },
          })
          .catch(() => null)
      : null;
    const accessToken =
      tokenResult?.accessToken ??
      (providerId === "vercel" ? await getUserVercelToken(userId) : null);

    if (accessToken) {
      revoked = await revokeRemoteOAuthToken(
        providerId as "vercel" | "google",
        accessToken,
      );
    }
  } catch {
    // Non-fatal: still delete the local account row below.
  }

  const deletedRows = await db
    .delete(accountsTable)
    .where(
      and(
        eq(accountsTable.userId, userId),
        eq(accountsTable.providerId, providerId),
      ),
    )
    .returning({ id: accountsTable.id });

  return Response.json({
    ok: true,
    revoked,
    deletedCount: deletedRows.length,
  });
}
