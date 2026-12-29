import { afterEach, describe, expect, mock, test } from "bun:test";
import { fetchReviewFixDraft } from "./review-fix-draft-dialog";

const originalFetch = globalThis.fetch;
const selection = {
  runId: "run-a",
  chatId: "chat-a",
  expectedHeadSha: "a".repeat(40),
  findingIndex: 0,
};
const draft = {
  selection,
  repoOwner: "fixture",
  repoName: "repository",
  branch: "review",
  prNumber: 42,
  findings: [],
  prompt: "synthetic review draft",
};

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("review draft viewer receipt", () => {
  test("only matching authenticated viewer receipt can supply a scoped draft", async () => {
    const fetcher = mock(async () =>
      Response.json({ draft, userId: "account-a" }),
    );
    globalThis.fetch = Object.assign(fetcher, { preconnect() {} });
    expect(
      await fetchReviewFixDraft(selection, undefined, false, "account-a"),
    ).toEqual(draft);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  test("wrong or missing account receipt fails closed before returning draft", async () => {
    for (const response of [{ draft, userId: "account-b" }, { draft }]) {
      globalThis.fetch = Object.assign(
        mock(async () => Response.json(response)),
        { preconnect() {} },
      );
      await expect(
        fetchReviewFixDraft(selection, undefined, false, "account-a"),
      ).rejects.toThrow("Review draft account could not be verified");
    }
  });

  test("unscoped existing draft callers retain their existing read-only contract", async () => {
    globalThis.fetch = Object.assign(
      mock(async () => Response.json({ draft })),
      { preconnect() {} },
    );
    expect(await fetchReviewFixDraft(selection)).toEqual(draft);
  });
});
