import { beforeEach, expect, mock, test } from "bun:test";
const SHA = "a".repeat(40);
let allowed = true,
  auth = true,
  storedSha = SHA,
  storedUrl = "https://github.com/owner/repo/commit/" + SHA,
  repoName = "repo",
  returnedSha = SHA;
const fetchCommit = mock(async (_params: unknown) => ({
  data: {
    sha: returnedSha,
    files: [
      {
        filename: "src/changed.ts",
        status: "modified",
        additions: 1,
        deletions: 1,
        patch: "@@ -1 +1 @@\n-old\n+new",
      },
      {
        filename: "src/unrelated.ts",
        status: "added",
        additions: 3,
        deletions: 0,
        patch: "@@ -0,0 +1 @@\n+x",
      },
    ],
  },
}));
mock.module("@/app/api/sessions/_lib/session-context", () => ({
  requireAuthenticatedUser: async () =>
    auth
      ? { ok: true, userId: "owner-user" }
      : {
          ok: false,
          response: Response.json({ error: "Unauthorized" }, { status: 401 }),
        },
  requireOwnedSessionChat: async (params: {
    sessionId: string;
    chatId: string;
  }) =>
    allowed && params.sessionId === "session-1" && params.chatId === "chat-1"
      ? {
          ok: true,
          sessionRecord: {
            repoOwner: "owner",
            repoName,
            sandboxState: { type: "boxd" },
          },
        }
      : {
          ok: false,
          response: Response.json({ error: "Forbidden" }, { status: 403 }),
        },
}));
mock.module("@/lib/db/sessions", () => ({
  getChatMessageById: async (id: string) =>
    id === "a1"
      ? {
          id,
          chatId: "chat-1",
          role: "assistant",
          parts: {
            parts: [
              {
                type: "tool-edit",
                state: "output-available",
                input: {
                  filePath: "/home/boxd/workspace/src/changed.ts",
                  oldString: "old",
                  newString: "new",
                },
                output: { success: true },
              },
              {
                type: "data-commit",
                data: {
                  status: "success",
                  committed: true,
                  commitSha: storedSha,
                  url: storedUrl,
                },
              },
            ],
          },
        }
      : null,
}));
const getUserOctokit = mock(async (_user: string) => ({
  rest: { repos: { getCommit: fetchCommit } },
}));
mock.module("@/lib/github/client", () => ({ getUserOctokit }));
const { GET } = await import("./route");
const request = (sessionId = "session-1", messageId = "a1") =>
  GET(new Request("http://localhost/?messageId=" + messageId + "&ref=main"), {
    params: Promise.resolve({ sessionId }),
  });
beforeEach(() => {
  allowed = true;
  auth = true;
  storedSha = SHA;
  storedUrl = "https://github.com/owner/repo/commit/" + SHA;
  repoName = "repo";
  returnedSha = SHA;
  fetchCommit.mockClear();
  getUserOctokit.mockClear();
});
test("scoped persisted SHA returns only selected version files; no caller-supplied branch or SHA", async () => {
  const response = await request();
  expect(response.status).toBe(200);
  const { files } = await response.json();
  expect(files.map((f: { path: string }) => f.path)).toEqual([
    "src/changed.ts",
  ]);
  expect(files[0].diff).toContain("@@ -1 +1 @@");
  expect(fetchCommit).toHaveBeenCalledWith({
    owner: "owner",
    repo: "repo",
    ref: SHA,
    per_page: 100,
    page: 1,
  });
  expect(getUserOctokit).toHaveBeenCalledWith("owner-user");
});
test("cross-session or unauthorized request never queries GitHub", async () => {
  expect((await request("different-session")).status).toBe(403);
  auth = false;
  expect((await request()).status).toBe(401);
  expect(fetchCommit).not.toHaveBeenCalled();
});
test("repo switched or no persisted immutable SHA yields fallback, not network or current branch diff", async () => {
  repoName = "new-repo";
  expect(await (await request()).json()).toEqual({ files: [] });
  repoName = "repo";
  storedSha = "main";
  expect(await (await request()).json()).toEqual({ files: [] });
  expect(fetchCommit).not.toHaveBeenCalled();
});
test("different SHA returned by GitHub is rejected", async () => {
  returnedSha = "b".repeat(40);
  expect(await (await request()).json()).toEqual({ files: [] });
});
