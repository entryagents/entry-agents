const DEFAULT_GITHUB_APP_OAUTH_SCOPES = ["read:user", "user:email"];
const DEFAULT_GITHUB_OAUTH_APP_SCOPES = [
  "read:user",
  "user:email",
  "repo",
  "read:org",
];

function parseScopeList(raw: string | undefined): string[] | null {
  if (!raw) return null;
  const parsed = raw
    .split(/[\s,]+/)
    .map((scope) => scope.trim())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : null;
}

export interface GitHubOAuthClientConfig {
  clientId: string;
  clientSecret: string;
  isOAuthApp: boolean;
  scopes: string[];
}

/**
 * Resolves the GitHub OAuth credentials used by Better Auth for user login and
 * account linking.
 *
 * When `GITHUB_OAUTH_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET` are set
 * (a standalone GitHub OAuth App, `Ov23...`), Better Auth issues `gho_...`
 * tokens with `repo` + `read:org` scopes so agents can fork, push, and open
 * pull requests on any external repository without users pasting a PAT.
 *
 * Otherwise, falls back to the GitHub App's OAuth client
 * (`NEXT_PUBLIC_GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`, `Iv23...`), which
 * issues `ghu_...` user-to-server tokens scoped to installed repositories.
 */
export function getGitHubOAuthClientConfig(): GitHubOAuthClientConfig {
  const oauthClientId = process.env.GITHUB_OAUTH_CLIENT_ID?.trim();
  const oauthClientSecret = process.env.GITHUB_OAUTH_CLIENT_SECRET?.trim();

  if (oauthClientId && oauthClientSecret) {
    return {
      clientId: oauthClientId,
      clientSecret: oauthClientSecret,
      isOAuthApp: true,
      scopes:
        parseScopeList(process.env.GITHUB_OAUTH_SCOPES) ??
        DEFAULT_GITHUB_OAUTH_APP_SCOPES,
    };
  }

  return {
    clientId: process.env.NEXT_PUBLIC_GITHUB_CLIENT_ID?.trim() ?? "",
    clientSecret: process.env.GITHUB_CLIENT_SECRET?.trim() ?? "",
    isOAuthApp: false,
    scopes: DEFAULT_GITHUB_APP_OAUTH_SCOPES,
  };
}

/**
 * Returns the matching GitHub client ID/secret pair for revoking a specific
 * access token. Matches `gho_` tokens to the standalone OAuth App credentials
 * and `ghu_` tokens to the GitHub App credentials so revocation continues to
 * work cleanly while users migrate between the two.
 */
export function getGitHubTokenRevocationConfig(token: string): {
  clientId: string;
  clientSecret: string;
} | null {
  const oauthId = process.env.GITHUB_OAUTH_CLIENT_ID?.trim();
  const oauthSecret = process.env.GITHUB_OAUTH_CLIENT_SECRET?.trim();
  const appId = process.env.NEXT_PUBLIC_GITHUB_CLIENT_ID?.trim();
  const appSecret = process.env.GITHUB_CLIENT_SECRET?.trim();

  if (token.startsWith("gho_") && oauthId && oauthSecret) {
    return { clientId: oauthId, clientSecret: oauthSecret };
  }
  if (token.startsWith("ghu_") && appId && appSecret) {
    return { clientId: appId, clientSecret: appSecret };
  }

  const active = getGitHubOAuthClientConfig();
  if (active.clientId && active.clientSecret) {
    return { clientId: active.clientId, clientSecret: active.clientSecret };
  }
  return null;
}

export function isGitHubOAuthAppToken(token: string): boolean {
  return token.startsWith("gho_");
}
