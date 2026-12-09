import { afterEach, describe, expect, it } from "bun:test";
import {
  getGitHubOAuthClientConfig,
  getGitHubTokenRevocationConfig,
  isGitHubOAuthAppToken,
} from "./oauth-config";

const ENV_KEYS = [
  "GITHUB_OAUTH_CLIENT_ID",
  "GITHUB_OAUTH_CLIENT_SECRET",
  "GITHUB_OAUTH_SCOPES",
  "NEXT_PUBLIC_GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
] as const;

const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
});

describe("GitHub OAuth config resolution", () => {
  it("falls back to GitHub App credentials when standalone OAuth App vars are unset", () => {
    delete process.env.GITHUB_OAUTH_CLIENT_ID;
    delete process.env.GITHUB_OAUTH_CLIENT_SECRET;
    delete process.env.GITHUB_OAUTH_SCOPES;
    process.env.NEXT_PUBLIC_GITHUB_CLIENT_ID = "Iv23_app_id";
    process.env.GITHUB_CLIENT_SECRET = "app_secret";

    const config = getGitHubOAuthClientConfig();
    expect(config).toEqual({
      clientId: "Iv23_app_id",
      clientSecret: "app_secret",
      isOAuthApp: false,
      scopes: ["read:user", "user:email"],
    });
  });

  it("uses standalone GitHub OAuth App credentials and repo scopes when configured", () => {
    process.env.GITHUB_OAUTH_CLIENT_ID = "Ov23_oauth_id";
    process.env.GITHUB_OAUTH_CLIENT_SECRET = "oauth_secret";
    delete process.env.GITHUB_OAUTH_SCOPES;
    process.env.NEXT_PUBLIC_GITHUB_CLIENT_ID = "Iv23_app_id";
    process.env.GITHUB_CLIENT_SECRET = "app_secret";

    const config = getGitHubOAuthClientConfig();
    expect(config).toEqual({
      clientId: "Ov23_oauth_id",
      clientSecret: "oauth_secret",
      isOAuthApp: true,
      scopes: ["read:user", "user:email", "repo", "read:org"],
    });
  });

  it("supports custom GITHUB_OAUTH_SCOPES override", () => {
    process.env.GITHUB_OAUTH_CLIENT_ID = "Ov23_oauth_id";
    process.env.GITHUB_OAUTH_CLIENT_SECRET = "oauth_secret";
    process.env.GITHUB_OAUTH_SCOPES = "read:user, user:email public_repo";

    const config = getGitHubOAuthClientConfig();
    expect(config.scopes).toEqual(["read:user", "user:email", "public_repo"]);
  });

  it("matches gho_ and ghu_ tokens to their respective client credentials during revocation", () => {
    process.env.GITHUB_OAUTH_CLIENT_ID = "Ov23_oauth_id";
    process.env.GITHUB_OAUTH_CLIENT_SECRET = "oauth_secret";
    process.env.NEXT_PUBLIC_GITHUB_CLIENT_ID = "Iv23_app_id";
    process.env.GITHUB_CLIENT_SECRET = "app_secret";

    expect(getGitHubTokenRevocationConfig("gho_123")).toEqual({
      clientId: "Ov23_oauth_id",
      clientSecret: "oauth_secret",
    });
    expect(getGitHubTokenRevocationConfig("ghu_456")).toEqual({
      clientId: "Iv23_app_id",
      clientSecret: "app_secret",
    });
    expect(isGitHubOAuthAppToken("gho_123")).toBe(true);
    expect(isGitHubOAuthAppToken("ghu_456")).toBe(false);
  });
});
