import { beforeEach, describe, expect, mock, test } from "bun:test";

const userGet = mock(async (_params: unknown) => ({
  data: { id: 42, default_branch: "main", permissions: { push: true } },
}));
const installationGet = mock(async (_params: unknown) => ({}));
const getInstallation = mock(async (_user: string, _owner: string) => ({
  installationId: 12,
}));
const getUserOctokit = mock(async (_user: string) => ({
  rest: { repos: { get: userGet } },
}));
const withScoped = mock(
  async (params: {
    operation: (octokit: unknown) => Promise<unknown>;
    signal?: AbortSignal;
  }) => params.operation({ rest: { repos: { get: installationGet } } }),
);
const getAppJwt = mock(async () => "fixture-jwt");
const sync = mock(async () => 0);
mock.module("@/lib/db/installations", () => ({
  getInstallationByAccountLogin: getInstallation,
}));
mock.module("./client", () => ({ getUserOctokit }));
mock.module("./token", () => ({ getUserGitHubToken: async () => "fixture" }));
mock.module("./sync", () => ({
  GitHubSyncTransientError: Error,
  syncUserInstallationsWithRetry: sync,
}));
mock.module("./app", () => ({
  withScopedInstallationOctokit: withScoped,
  getAppJwt,
  mintReadOnlyInstallationToken: async () => "fixture-token",
  mintInstallationToken: async () => ({ token: "fixture-token" }),
  revokeInstallationToken: async () => {},
}));

const { verifyReviewRepoAccess } = await import("./review-repo-access");
const review = { userId: "user", repoOwner: "owner", repoName: "repo" };

beforeEach(() => {
  userGet.mockClear();
  installationGet.mockClear();
  getInstallation.mockClear();
  getUserOctokit.mockClear();
  withScoped.mockClear();
  getAppJwt.mockClear();
  sync.mockClear();
});

describe("review authorization cancellation boundaries", () => {
  test("passes the same signal through actor and installation access checks", async () => {
    const controller = new AbortController();
    expect(await verifyReviewRepoAccess(review, controller.signal)).toEqual({
      repositoryId: 42,
      installationId: 12,
    });
    expect(userGet).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      request: { signal: controller.signal },
    });
    expect(installationGet).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      request: { signal: controller.signal },
    });
    expect(withScoped.mock.calls[0]?.[0].signal).toBe(controller.signal);
  });
  test("denied write access cannot mint a review token", async () => {
    userGet.mockImplementationOnce(async () => ({
      data: { id: 42, default_branch: "main", permissions: { push: false } },
    }));
    expect(
      await verifyReviewRepoAccess(review, new AbortController().signal),
    ).toBeNull();
    expect(getInstallation).not.toHaveBeenCalled();
    expect(withScoped).not.toHaveBeenCalled();
    expect(getAppJwt).not.toHaveBeenCalled();
  });
  test("an aborted OAuth/DB lookup never dispatches a later GitHub or sync operation", async () => {
    let resolveUser: (
      result: Awaited<ReturnType<typeof getUserOctokit>>,
    ) => void = () => {};
    getUserOctokit.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUser = resolve;
        }),
    );
    const controller = new AbortController();
    const pending = verifyReviewRepoAccess(review, controller.signal);
    expect(getUserOctokit).toHaveBeenCalledTimes(1);
    controller.abort();
    resolveUser({ rest: { repos: { get: userGet } } });
    expect(await pending).toBeNull();
    expect(userGet).not.toHaveBeenCalled();
    expect(getInstallation).not.toHaveBeenCalled();
    expect(withScoped).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    expect(getAppJwt).not.toHaveBeenCalled();
  });
});
