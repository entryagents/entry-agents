import { expect, mock, test } from "bun:test";
let access: { installationId: number; repositoryId: number } | null = {
  installationId: 42,
  repositoryId: 123,
};
const verifyReviewRepoAccess = mock(async () => access);
const mintInstallationToken = mock(async (_params: unknown) => ({
  token: "scoped-test-token",
}));
mock.module("@/lib/github/review-repo-access", () => ({
  verifyReviewRepoAccess,
}));
mock.module("@/lib/github/app", () => ({ mintInstallationToken }));
const { getReviewSandboxSetupToken } = await import("./review-sandbox-access");
const params = { userId: "account", repoOwner: "Entry", repoName: "Repo" };

test("review sandbox clone receives only one-repository contents read token", async () => {
  access = { installationId: 42, repositoryId: 123 };
  mintInstallationToken.mockClear();
  expect(await getReviewSandboxSetupToken(params)).toEqual({
    token: "scoped-test-token",
    isInstallationToken: true,
  });
  expect(verifyReviewRepoAccess).toHaveBeenCalledWith(params);
  expect(mintInstallationToken).toHaveBeenCalledWith({
    installationId: 42,
    repositoryIds: [123],
    permissions: { contents: "read" },
  });
});

test("lost installation fails closed without any broader credential fallback", async () => {
  access = null;
  mintInstallationToken.mockClear();
  await expect(getReviewSandboxSetupToken(params)).rejects.toThrow(
    "requires an authorized GitHub App installation",
  );
  expect(mintInstallationToken).not.toHaveBeenCalled();
});
