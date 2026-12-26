import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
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

  test("a stalled scoped-token resolver cannot consume the entire workflow step", async () => {
    // Accelerate the actual auth deadline, not the resolver.
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      originalTimeout(ms === 30_000 ? 10 : ms),
    );
    const fetchMock = mock(async () => Response.json({}));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const getGitToken = mock(async () => "must-not-be-used");
    let receivedSignal: AbortSignal | undefined;
    let rejectLate: (error: Error) => void = () => {};
    const getReadToken = mock(
      (signal?: AbortSignal) =>
        new Promise<string | null>((_resolve, reject) => {
          receivedSignal = signal;
          rejectLate = reject;
        }),
    );
    let fixtureTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        githubReadTool.execute!(
          { action: "get_pr", prNumber: 1 },
          {
            toolCallId: "test",
            messages: [],
            experimental_context: {
              github: {
                readOnly: true,
                repoOwner: "owner",
                repoName: "repo",
                getReadToken,
                getGitToken,
              },
            },
          },
        ),
        new Promise<never>((_resolve, reject) => {
          fixtureTimer = setTimeout(
            () => reject(new Error("review auth did not settle")),
            250,
          );
        }),
      ]);
      expect(result).toMatchObject({
        ok: false,
        error: "GitHub read authorization was interrupted or timed out.",
      });
      expect(receivedSignal?.aborted).toBe(true);
      expect(getReadToken).toHaveBeenCalledTimes(1);
      expect(getGitToken).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      rejectLate(new Error("late dependency rejection"));
      await Promise.resolve();
    } finally {
      if (fixtureTimer !== undefined) clearTimeout(fixtureTimer);
      timeout.mockRestore();
    }
  });

  test("caller cancellation is propagated before dispatching another read", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchMock = mock(async () => Response.json({}));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const getReadToken = mock(async () => "must-not-be-used");
    const result = await githubReadTool.execute!(
      { action: "get_pr", prNumber: 1 },
      {
        toolCallId: "test",
        messages: [],
        abortSignal: controller.signal,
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
    expect(result).toMatchObject({
      ok: false,
      error: "GitHub read authorization was interrupted or timed out.",
    });
    expect(getReadToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("allows authorized same-repository evidence reads", async () => {
    const fetchMock = mock(async () =>
      Response.json({
        number: 1,
        head: { sha: "a".repeat(40) },
        base: { sha: "b".repeat(40) },
      }),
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
      baseSha: "b".repeat(40),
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

test("exact page size without a next link is complete, manifest contains metadata but no patches", async () => {
  const request = mock(async (url: string) => {
    expect(url).toContain("per_page=1&page=2");
    return Response.json([
      {
        filename: "a.ts",
        status: "modified",
        additions: 1,
        deletions: 1,
        patch: "@@ -1 +1 @@\n-old\n+new",
      },
    ]);
  });
  globalThis.fetch = request as unknown as typeof fetch;
  const result = await githubReadTool.execute!(
    {
      action: "list_pr_files",
      prNumber: 1,
      fileView: "manifest",
      limit: 1,
      page: 2,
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
  expect(result).toMatchObject({
    ok: true,
    page: 2,
    perPage: 1,
    hasNextPage: false,
    truncated: false,
    fileView: "manifest",
    files: [
      { filename: "a.ts", status: "modified", additions: 1, deletions: 1 },
    ],
  });
  expect(JSON.stringify(result)).not.toContain("patch");
  expect(request).toHaveBeenCalledTimes(1);
});

test("patch view admits complete patch and rejects upstream omission with matching local size", async () => {
  globalThis.fetch = mock(async () =>
    Response.json([
      {
        filename: "valid.ts",
        status: "modified",
        additions: 1,
        deletions: 1,
        patch: "@@ -1 +1 @@\n-old\n+new",
      },
      {
        filename: "partial.ts",
        status: "modified",
        additions: 2,
        deletions: 1,
        patch: "@@ -1 +1 @@\n-old\n+new",
      },
      { filename: "binary", status: "added", additions: 0, deletions: 0 },
    ]),
  ) as unknown as typeof fetch;
  const result = await githubReadTool.execute!(
    {
      action: "list_pr_files",
      prNumber: 1,
      fileView: "patches",
      limit: 3,
      page: 1,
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
  expect(result).toMatchObject({
    files: [
      { filename: "valid.ts", patchComplete: true, patchTruncated: false },
      { filename: "partial.ts", patchComplete: false, patchTruncated: false },
      { filename: "binary", patchComplete: false },
    ],
  });
});

test("get_file requires explicit whole valid UTF-8 bytes and real file status", async () => {
  const ctx = {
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
  };
  const input = {
    action: "get_file" as const,
    path: "a.ts",
    ref: "a".repeat(40),
  };
  const text = "héllo";
  const good = {
    type: "file",
    path: "a.ts",
    size: Buffer.byteLength(text),
    encoding: "base64",
    content: Buffer.from(text).toString("base64"),
  };
  globalThis.fetch = mock(async () =>
    Response.json(good),
  ) as unknown as typeof fetch;
  expect(await githubReadTool.execute!(input, ctx)).toMatchObject({
    ok: true,
    encoding: "utf8",
    size: Buffer.byteLength(text),
    content: text,
    truncated: false,
  });
  for (const bad of [
    { ...good, size: undefined },
    { ...good, encoding: "none", content: "" },
    { ...good, type: "symlink" },
    { ...good, size: 99 },
    { ...good, content: "%%%" },
    { ...good, content: "/w==", size: 1 },
  ]) {
    globalThis.fetch = mock(async () =>
      Response.json(bad),
    ) as unknown as typeof fetch;
    expect(await githubReadTool.execute!(input, ctx)).toMatchObject({
      ok: false,
    });
  }
  globalThis.fetch = mock(async () =>
    Response.json({ ...good, size: 0, content: "" }),
  ) as unknown as typeof fetch;
  expect(await githubReadTool.execute!(input, ctx)).toMatchObject({
    ok: true,
    size: 0,
    encoding: "utf8",
    content: "",
    truncated: false,
  });
});
