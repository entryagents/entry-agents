import { afterEach, describe, expect, mock, test } from "bun:test";
import { githubReadTool } from "./github-read";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("read-only review GitHub scope", () => {
  test("rejects another repository before resolving credentials or network", async () => {
    const fetchMock = mock(async () => Response.json({}));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const getReadToken = mock(async () => "mock-token");
    const output = await githubReadTool.execute!(
      {
        action: "get_pr",
        owner: "other",
        repo: "private",
        prNumber: 1,
      },
      {
        toolCallId: "test",
        messages: [],
        experimental_context: {
          github: {
            readOnly: true,
            repoOwner: "owner",
            repoName: "repo",
            getReadToken,
          },
        },
      },
    );
    expect(output).toMatchObject({
      ok: false,
      error: "Review reads are scoped to the linked repository.",
    });
    expect(getReadToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("fails closed when scoped token is absent, no OAuth fallback or anonymous request", async () => {
    const fetchMock = mock(async () => Response.json({}));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const getGitToken = mock(async () => "must-not-be-used");
    const output = await githubReadTool.execute!(
      {
        action: "get_pr",
        prNumber: 1,
      },
      {
        toolCallId: "test",
        messages: [],
        experimental_context: {
          github: {
            readOnly: true,
            repoOwner: "owner",
            repoName: "repo",
            getReadToken: async () => null,
            getGitToken,
          },
        },
      },
    );
    expect(output).toMatchObject({
      ok: false,
      error: "No authorized repository-scoped review read token.",
    });
    expect(getGitToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("allows authorized same-repository evidence reads", async () => {
    const fetchMock = mock(async () =>
      Response.json({ number: 1, head: { sha: "a".repeat(40) } }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const output = await githubReadTool.execute!(
      {
        action: "get_pr",
        owner: "OWNER",
        repo: "REPO",
        prNumber: 1,
      },
      {
        toolCallId: "test",
        messages: [],
        experimental_context: {
          github: {
            readOnly: true,
            repoOwner: "owner",
            repoName: "repo",
            getReadToken: async () => "mock-token",
          },
        },
      },
    );
    expect(output).toMatchObject({
      ok: true,
      number: 1,
      headSha: "a".repeat(40),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  test("changed-file evidence exposes page and patch truncation", async () => {
    globalThis.fetch = mock(async () =>
      Response.json([{ filename: "changed.ts", patch: "x".repeat(1800) }], {
        headers: { Link: '<https://api.github.com/page2>; rel="next"' },
      }),
    ) as unknown as typeof fetch;
    const output = await githubReadTool.execute!(
      {
        action: "list_pr_files",
        prNumber: 1,
      },
      {
        toolCallId: "test",
        messages: [],
        experimental_context: {
          github: {
            readOnly: true,
            repoOwner: "owner",
            repoName: "repo",
            getReadToken: async () => "mock-token",
          },
        },
      },
    );
    expect(output).toMatchObject({
      ok: true,
      truncated: true,
      files: [
        {
          filename: "changed.ts",
          patchTruncated: true,
          patch: "x".repeat(1600),
        },
      ],
    });
  });
});
