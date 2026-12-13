import { betterAuth, type BetterAuthPlugin } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type {
  GithubProfile,
  GoogleProfile,
  VercelProfile,
} from "better-auth/social-providers";
import { nanoid } from "nanoid";
import {
  getAllowedAuthHosts,
  getAuthBaseURLFallback,
} from "@/lib/auth/host-config";
import { deriveAuthUsername } from "@/lib/auth/username";
import { db } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { getGitHubOAuthClientConfig } from "@/lib/github/oauth-config";

function mapVercelProfileToUser(profile: VercelProfile): { username: string } {
  return {
    username: deriveAuthUsername({
      id: profile.sub,
      preferred_username: profile.preferred_username,
      email: profile.email,
      name: profile.name,
    }),
  };
}

function mapGoogleProfileToUser(profile: GoogleProfile): { username: string } {
  return {
    username: deriveAuthUsername({
      id: profile.sub,
      email: profile.email,
      name: profile.name,
    }),
  };
}

function mapGitHubProfileToUser(profile: GithubProfile): {
  username: string;
  email: string;
} {
  return {
    // GitHub can hide a user's email even when the user:email scope is granted.
    // Better Auth requires an email to create the user, so use GitHub's stable
    // noreply identity when the public profile does not include one.
    email:
      profile.email ??
      `${profile.id}+${profile.login}@users.noreply.github.com`,
    username: deriveAuthUsername({
      id: profile.id,
      username: profile.login,
      email: profile.email,
      name: profile.name,
    }),
  };
}

const VERCEL_OAUTH_TOKEN_ENDPOINT = "https://api.vercel.com/login/oauth/token";

interface RefreshedOAuthTokens {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  scopes?: string[];
  idToken?: string;
  accessTokenExpiresAt?: Date;
  refreshTokenExpiresAt?: Date;
}

/**
 * Exchanges a stored Vercel refresh token for a fresh access token.
 *
 * Better Auth's built-in `vercel` social provider does NOT implement
 * `refreshAccessToken` (unlike google/github/etc.), so
 * `auth.api.getAccessToken` silently kept handing back the original
 * access token after it expired (~1h after sign-in). That expired token
 * was then brokered into the sandbox for `vercel_cli` and sent as the
 * Bearer for `vercel_api`, which is exactly why both tools reported
 * "invalid credentials / invalid token". We already request
 * `offline_access`, so a refresh token is stored -- it just was never used.
 */
export async function refreshVercelAccessToken(
  refreshToken: string,
): Promise<RefreshedOAuthTokens> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: process.env.NEXT_PUBLIC_VERCEL_APP_CLIENT_ID ?? "",
    client_secret: process.env.VERCEL_APP_CLIENT_SECRET ?? "",
  });

  const response = await fetch(VERCEL_OAUTH_TOKEN_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body,
    cache: "no-store",
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(
      `Vercel token refresh failed (${response.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`,
    );
  }

  const data = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    token_type?: string;
    scope?: string;
    id_token?: string;
    expires_in?: number;
    refresh_token_expires_in?: number;
  };

  if (!data.access_token) {
    throw new Error("Vercel token refresh returned no access_token");
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    tokenType: data.token_type,
    scopes: data.scope ? data.scope.split(" ") : undefined,
    idToken: data.id_token,
    accessTokenExpiresAt: data.expires_in
      ? new Date(Date.now() + data.expires_in * 1000)
      : undefined,
    refreshTokenExpiresAt: data.refresh_token_expires_in
      ? new Date(Date.now() + data.refresh_token_expires_in * 1000)
      : undefined,
  };
}

/**
 * Attaches `refreshAccessToken` to the Vercel social provider at auth
 * context init so Better Auth's normal `getAccessToken` (auto-refresh when
 * within 5s of expiry) and `refreshToken` endpoints work for Vercel the
 * same way they already do for every other provider.
 */
const vercelTokenRefreshPlugin = {
  id: "vercel-token-refresh",
  init(ctx) {
    const providers = (ctx as { socialProviders?: unknown }).socialProviders;
    if (!Array.isArray(providers)) return;
    for (const provider of providers as Array<{
      id: string;
      refreshAccessToken?: (token: string) => Promise<RefreshedOAuthTokens>;
    }>) {
      if (provider.id === "vercel" && !provider.refreshAccessToken) {
        provider.refreshAccessToken = refreshVercelAccessToken;
      }
    }
  },
} satisfies BetterAuthPlugin;

const authBaseURLFallback = getAuthBaseURLFallback();
const authAllowedHosts = getAllowedAuthHosts();

export const auth = betterAuth({
  secret: process.env.BETTER_AUTH_SECRET,
  baseURL: {
    allowedHosts: authAllowedHosts,
    ...(authBaseURLFallback ? { fallback: authBaseURLFallback } : {}),
  },

  database: drizzleAdapter(db, {
    provider: "pg",
    schema: {
      users: schema.users,
      auth_sessions: schema.authSessions,
      account: schema.accounts,
      verification: schema.verification,
    },
  }),

  user: {
    modelName: "users",
    fields: {
      image: "avatarUrl",
    },
    additionalFields: {
      username: { type: "string", required: true },
      lastLoginAt: { type: "date", required: false },
    },
  },

  databaseHooks: {
    user: {
      create: {
        before: async (user) => ({
          data: {
            username: deriveAuthUsername(user),
          },
        }),
        after: async (user) => {
          try {
            await db.insert(schema.creditTransactions).values({
              id: nanoid(),
              userId: user.id,
              type: "signup_trial",
              amountCents: 50,
              balanceAfterCents:
                (user as { creditBalanceCents?: number }).creditBalanceCents ??
                50,
              description: "Welcome credit ($0.50)",
            });
          } catch (err) {
            console.error(
              "[auth] Failed to insert initial signup_trial transaction:",
              err,
            );
          }

          if (user.email) {
            void import("@/lib/email/client")
              .then(({ sendWelcomeEmail }) =>
                sendWelcomeEmail({
                  userId: user.id,
                  email: user.email,
                  name: user.name,
                }),
              )
              .catch((err) => {
                console.warn("[auth] Failed to send welcome email:", err);
              });
          }
        },
      },
    },
  },

  session: {
    modelName: "auth_sessions",
    // Disable strict 24h freshness gate so users with valid long-lived
    // sessions can disconnect linked OAuth providers (Vercel/Google) without
    // hitting Better Auth's SESSION_NOT_FRESH error.
    freshAge: 0,
  },

  account: {
    encryptOAuthTokens: true,
    accountLinking: {
      enabled: true,
      trustedProviders: ["vercel", "github", "google"],
      allowDifferentEmails: true,
    },
  },

  socialProviders: {
    vercel: {
      clientId: process.env.NEXT_PUBLIC_VERCEL_APP_CLIENT_ID ?? "",
      clientSecret: process.env.VERCEL_APP_CLIENT_SECRET ?? "",
      scope: ["openid", "email", "profile", "offline_access"],
      overrideUserInfoOnSignIn: true,
      mapProfileToUser: mapVercelProfileToUser,
    },
    github: (() => {
      const githubOAuth = getGitHubOAuthClientConfig();
      return {
        clientId: githubOAuth.clientId,
        clientSecret: githubOAuth.clientSecret,
        // user:email lets Better Auth fetch /user/emails and pick the user's
        // primary verified email. When a standalone GitHub OAuth App is
        // configured (GITHUB_OAUTH_CLIENT_ID / GITHUB_OAUTH_CLIENT_SECRET),
        // also requests repo + read:org so agents can fork, push, and open PRs
        // on external repositories without users pasting a PAT.
        scope: githubOAuth.scopes,
        mapProfileToUser: mapGitHubProfileToUser,
      };
    })(),
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID ?? "",
      clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "",
      mapProfileToUser: mapGoogleProfileToUser,
    },
  },

  plugins: [vercelTokenRefreshPlugin],

  advanced: {
    trustedProxyHeaders: true,
    database: {
      generateId: () => nanoid(),
    },
  },
});
