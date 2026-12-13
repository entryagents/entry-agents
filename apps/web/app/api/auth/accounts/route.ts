import { eq } from "drizzle-orm";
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
    const normalized = parts[1].replaceAll("-", "+").replaceAll("_", "/");
    const json = Buffer.from(normalized, "base64").toString("utf8");
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function fetchVercelIdentity(userId: string): Promise<{
  username: string | null;
  email: string | null;
  name: string | null;
  avatarUrl: string | null;
  tokenExpired: boolean;
}> {
  let token =
    (await getUserVercelToken(userId)) ??
    (await refreshUserVercelToken(userId));
  if (!token) {
    return {
      username: null,
      email: null,
      name: null,
      avatarUrl: null,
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
    return {
      username: null,
      email: null,
      name: null,
      avatarUrl: null,
      tokenExpired: res?.status === 401 || res?.status === 403,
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
  return {
    username: typeof u?.username === "string" ? u.username : null,
    email: typeof u?.email === "string" ? u.email : null,
    name: typeof u?.name === "string" ? u.name : null,
    avatarUrl:
      typeof u?.avatar === "string" && u.avatar
        ? u.avatar.startsWith("http")
          ? u.avatar
          : `https://vercel.com/api/www/avatar/${u.avatar}?s=64`
        : null,
    tokenExpired: false,
  };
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
        })
        .from(accountsTable)
        .where(eq(accountsTable.userId, session.user.id)),
    ]);

    const rowByProvider = new Map(dbRows.map((r) => [r.providerId, r]));

    const details: LinkedAccountDetail[] = await Promise.all(
      listedAccounts.map(async (account) => {
        const dbRow = rowByProvider.get(account.providerId);

        if (account.providerId === "vercel") {
          const id = await fetchVercelIdentity(session.user.id);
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
          const email =
            (typeof claims?.email === "string" && claims.email) ||
            session.user.email ||
            null;
          const name =
            (typeof claims?.name === "string" && claims.name) ||
            session.user.name ||
            null;
          const avatarUrl =
            (typeof claims?.picture === "string" && claims.picture) ||
            session.user.avatar ||
            null;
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
