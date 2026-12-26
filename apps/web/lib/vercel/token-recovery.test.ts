import { describe, expect, mock, test } from "bun:test";

mock.module("server-only", () => ({}));

let account = {
  id: "internal-account",
  externalId: "provider-account",
  updatedAt: new Date(0),
  accessTokenExpiresAt: new Date(Date.now() + 60_000),
  refreshTokenExpiresAt: new Date(Date.now() + 120_000),
};
const getAccessToken = mock(
  async (_args: { body: { accountId: string; userId: string } }) => ({
    accessToken: "fixture-token",
    accessTokenExpiresAt: new Date(Date.now() + 60_000),
  }),
);
const refreshToken = mock(
  async (_args: { body: { accountId: string; userId: string } }) => ({
    accessToken: "fixture-refresh",
    accessTokenExpiresAt: new Date(Date.now() + 60_000),
  }),
);

mock.module("@/lib/auth/config", () => ({
  auth: { api: { getAccessToken, refreshToken } },
}));
mock.module("@/lib/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [account] }) }),
    }),
  },
}));

const { getUserVercelToken, getUserVercelAuthInfo, refreshUserVercelToken } =
  await import("./token");

describe("Vercel auth recovery integration", () => {
  test("adapter failed get cools down fallback refresh, relink recovers immediately", async () => {
    getAccessToken.mockImplementationOnce(async () => {
      throw new Error("Failed to get a valid access token");
    });
    expect(await getUserVercelToken("user")).toBeNull();
    expect(await refreshUserVercelToken("user")).toBeNull();
    expect(await getUserVercelAuthInfo("user")).toBeNull();
    expect(getAccessToken).toHaveBeenCalledTimes(1);
    expect(refreshToken).not.toHaveBeenCalled();
    account = { ...account, updatedAt: new Date(1) };
    expect(await getUserVercelAuthInfo("user")).toMatchObject({
      token: "fixture-token",
      externalId: "provider-account",
    });
    expect(getAccessToken).toHaveBeenLastCalledWith({
      body: { accountId: "internal-account", userId: "user" },
    });
  });

  test("expired access and refresh dates skip provider call; valid relink recovers", async () => {
    getAccessToken.mockClear();
    refreshToken.mockClear();
    account = {
      ...account,
      updatedAt: new Date(2),
      accessTokenExpiresAt: new Date(0),
      refreshTokenExpiresAt: new Date(0),
    };
    expect(await getUserVercelToken("user")).toBeNull();
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(refreshToken).not.toHaveBeenCalled();
    account = {
      ...account,
      updatedAt: new Date(3),
      accessTokenExpiresAt: new Date(Date.now() + 60_000),
      refreshTokenExpiresAt: new Date(Date.now() + 120_000),
    };
    expect(await getUserVercelToken("user")).toBe("fixture-token");
  });

  test("stale returned access token gets one forced refresh while good token doesn't", async () => {
    getAccessToken.mockClear();
    refreshToken.mockClear();
    account = { ...account, updatedAt: new Date(4) };
    getAccessToken.mockImplementationOnce(async () => ({
      accessToken: "fixture-expired",
      accessTokenExpiresAt: new Date(0),
    }));
    expect(await getUserVercelToken("user")).toBe("fixture-refresh");
    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(await getUserVercelToken("user")).toBe("fixture-token");
    expect(refreshToken).toHaveBeenCalledTimes(1);
  });
});
