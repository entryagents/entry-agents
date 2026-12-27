import { beforeEach, expect, mock, test } from "bun:test";

interface TokenMetadata {
  hasAccessToken: boolean;
  hasRefreshToken: boolean;
  accessTokenExpiresAt: Date | null;
  refreshTokenExpiresAt: Date | null;
}
let row: TokenMetadata | null = null;
let selected: string[] = [];
let oauthCalls = 0;
let dbError = false;
let queryCalls = 0;
mock.module("@/lib/db/client", () => ({
  db: {
    select: (fields: Record<string, unknown>) => {
      selected = Object.keys(fields);
      queryCalls += 1;
      return {
        from: () => ({
          where: () => ({
            limit: async () => {
              if (dbError) throw new Error("Fixture DB unavailable");
              return row
                ? [
                    {
                      ...row,
                      id: "fixture-account",
                      externalId: "fixture-external",
                      updatedAt: new Date(0),
                    },
                  ]
                : [];
            },
          }),
        }),
      };
    },
  },
}));
mock.module("@/lib/auth/config", () => ({
  auth: {
    api: {
      getAccessToken: async () => {
        oauthCalls += 1;
        throw new Error("No OAuth call authorized");
      },
      refreshToken: async () => {
        oauthCalls += 1;
        throw new Error("No OAuth call authorized");
      },
    },
  },
}));
const { canAttemptVercelToolAuth, hasVercelAccountLinked } =
  await import("./token");
const expired = new Date(1);
const future = new Date(Date.now() + 86_400_000);
const metadata = (patch: Partial<TokenMetadata> = {}): TokenMetadata => ({
  hasAccessToken: false,
  hasRefreshToken: false,
  accessTokenExpiresAt: null,
  refreshTokenExpiresAt: null,
  ...patch,
});
beforeEach(() => {
  row = null;
  selected = [];
  oauthCalls = 0;
  queryCalls = 0;
  dbError = false;
});

test("link without any credential is not an advertised capability", async () => {
  row = metadata();
  expect(await hasVercelAccountLinked("fixture-user")).toBe(true);
  expect(await canAttemptVercelToolAuth("fixture-user")).toBe(false);
  expect(selected).toContain("hasAccessToken");
  expect(selected).toContain("hasRefreshToken");
  expect(selected).not.toContain("accessToken");
  expect(selected).not.toContain("refreshToken");
  expect(oauthCalls).toBe(0);
});
test.each([
  ["unlinked", null, false],
  [
    "expired access + expired refresh",
    metadata({
      hasAccessToken: true,
      hasRefreshToken: true,
      accessTokenExpiresAt: expired,
      refreshTokenExpiresAt: expired,
    }),
    false,
  ],
  [
    "expired access + no refresh",
    metadata({ hasAccessToken: true, accessTokenExpiresAt: expired }),
    false,
  ],
  [
    "valid access despite expired refresh",
    metadata({
      hasAccessToken: true,
      hasRefreshToken: true,
      accessTokenExpiresAt: future,
      refreshTokenExpiresAt: expired,
    }),
    true,
  ],
  ["known access expiry absent", metadata({ hasAccessToken: true }), true],
  [
    "refreshable expired access",
    metadata({
      hasAccessToken: true,
      hasRefreshToken: true,
      accessTokenExpiresAt: expired,
      refreshTokenExpiresAt: future,
    }),
    true,
  ],
  [
    "refresh only without known expiry",
    metadata({ hasRefreshToken: true }),
    true,
  ],
  [
    "expiry without stored credential",
    metadata({ accessTokenExpiresAt: future, refreshTokenExpiresAt: future }),
    false,
  ],
] as const)("%s", async (_label, candidate, result) => {
  row = candidate;
  expect(await canAttemptVercelToolAuth("fixture-user")).toBe(result);
  expect(queryCalls).toBe(1);
  expect(oauthCalls).toBe(0);
});
test("metadata query failure is not usable capability or OAuth retry", async () => {
  dbError = true;
  expect(await canAttemptVercelToolAuth("fixture-user")).toBe(false);
  expect(oauthCalls).toBe(0);
});
