import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

mock.module("@octokit/auth-app", () => ({
  createAppAuth: () => async () => ({ token: "fixture-jwt" }),
}));
const { mintInstallationToken, mintReadOnlyInstallationToken } =
  await import("./app");
const originalFetch = globalThis.fetch;
const originalId = process.env.GITHUB_APP_ID;
const originalKey = process.env.GITHUB_APP_PRIVATE_KEY;

beforeEach(() => {
  process.env.GITHUB_APP_ID = "123";
  process.env.GITHUB_APP_PRIVATE_KEY =
    "-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----";
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalId === undefined) delete process.env.GITHUB_APP_ID;
  else process.env.GITHUB_APP_ID = originalId;
  if (originalKey === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY;
  else process.env.GITHUB_APP_PRIVATE_KEY = originalKey;
});

describe("review token network cancellation", () => {
  test("abort signal reaches both real installation-token fetch implementations", async () => {
    for (const mint of [
      (signal: AbortSignal) =>
        mintInstallationToken({
          installationId: 12,
          repositoryIds: [42],
          permissions: { contents: "read" },
          signal,
        }),
      (signal: AbortSignal) => mintReadOnlyInstallationToken(12, signal),
    ]) {
      let dispatch: (signal: AbortSignal | null | undefined) => void = () => {};
      const dispatched = new Promise<AbortSignal | null | undefined>(
        (resolve) => {
          dispatch = resolve;
        },
      );
      const fetchMock = mock((_url: unknown, init?: RequestInit) => {
        dispatch(init?.signal);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason),
            { once: true },
          );
        });
      });
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const controller = new AbortController();
      const pending = mint(controller.signal);
      expect(await dispatched).toBe(controller.signal);
      controller.abort();
      await expect(pending).rejects.toThrow();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  test("pre-aborted token request never dispatches a fetch", async () => {
    const fetchMock = mock(async () => Response.json({ token: "unused" }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const controller = new AbortController();
    controller.abort();
    await expect(
      mintInstallationToken({
        installationId: 12,
        repositoryIds: [42],
        permissions: { contents: "read" },
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
