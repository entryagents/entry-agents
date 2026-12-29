import { beforeEach, describe, expect, mock, test } from "bun:test";

const head = "a".repeat(40);
const findings = [{ severity: "high", title: "Race", description: "Fix." }];
let run: Record<string, unknown> | null;
let accessAllowed: boolean;
let actualHead: string;
let actualRepo: string;
let calls: number;
let authAllowed: boolean;
mock.module("@/app/api/chat/_lib/chat-context", () => ({
  requireAuthenticatedUser: async () =>
    authAllowed
      ? { ok: true, userId: "user1" }
      : { ok: false, response: new Response(null, { status: 401 }) },
}));
mock.module("@/lib/db/automations", () => ({
  getPrReviewRunById: async () => run,
}));
mock.module("@/lib/github/review-repo-access", () => ({
  verifyReviewRepoAccess: async () => {
    calls++;
    return accessAllowed ? { installationId: 1, repositoryId: 2 } : null;
  },
  resolveReviewFixPullRequest: async () => {
    calls++;
    return {
      sha: actualHead,
      branch: "fix",
      repoOwner: "owner",
      repoName: actualRepo,
    };
  },
}));
const route = import("./route");
const context = { params: Promise.resolve({ runId: "run1" }) };
const url = "https://entry.example/api/github/pr-reviews/run1/start-fix";
const selection = {
  runId: "run1",
  chatId: "chat1",
  findingIndex: 0,
  expectedHeadSha: head,
};

describe("read-only fix draft endpoint", () => {
  beforeEach(() => {
    run = {
      id: "run1",
      userId: "user1",
      chatId: "chat1",
      status: "completed",
      repoOwner: "owner",
      repoName: "repo",
      prNumber: 1,
      headSha: head,
      findings,
    };
    accessAllowed = true;
    actualHead = head;
    actualRepo = "repo";
    calls = 0;
    authAllowed = true;
  });
  test("old auto-start POST is rejected before any network request", async () => {
    const { POST } = await route;
    const response = await POST(
      new Request(url, {
        method: "POST",
        body: JSON.stringify({ findingIndex: 0 }),
      }),
      context,
    );
    expect(response.status).toBe(400);
    expect(calls).toBe(0);
  });
  test("GET returns a draft only, not a launched workflow", async () => {
    const { GET } = await route;
    const response = await GET(
      new Request(url + "?reviewChatId=chat1&findingIndex=0"),
      context,
    );
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.userId).toBe("user1");
    expect(response.headers.get("Cache-Control")).toContain(
      "private, no-store",
    );
    expect(data.draft.selection.expectedHeadSha).toBe(head);
    expect(data.prompt).toBeUndefined();
    expect(data.workflowRunId).toBeUndefined();
    expect(data.draft.findings).toHaveLength(1);
  });
  test("explicit confirmed POST revalidates and returns the draft only", async () => {
    const { POST } = await route;
    const response = await POST(
      new Request(url, {
        method: "POST",
        body: JSON.stringify({ ...selection, confirm: true }),
      }),
      context,
    );
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
    const data = await response.json();
    expect(data.userId).toBe("user1");
    expect(response.headers.get("Cache-Control")).toContain(
      "private, no-store",
    );
    expect(data.draft.selection).toEqual(selection);
  });
  test("wrong chat or user, denied auth, failed status, invalid finding fail closed", async () => {
    const { GET } = await route;
    const call = (query = "reviewChatId=chat1&findingIndex=0") =>
      GET(new Request(url + "?" + query), context);
    expect((await call("reviewChatId=other")).status).toBe(404);
    expect((await call("reviewChatId=chat1&findingIndex=9")).status).toBe(409);
    run = { ...run, status: "running" };
    expect((await call()).status).toBe(409);
    run = { ...run, status: "completed", userId: "stranger" };
    expect((await call()).status).toBe(404);
    authAllowed = false;
    expect((await call()).status).toBe(401);
    expect(calls).toBe(0);
  });
  test("denied access, stale head and fork target fail closed", async () => {
    const { POST } = await route;
    const call = () =>
      POST(
        new Request(url, {
          method: "POST",
          body: JSON.stringify({ ...selection, confirm: true }),
        }),
        context,
      );
    accessAllowed = false;
    expect((await call()).status).toBe(403);
    accessAllowed = true;
    actualHead = "b".repeat(40);
    expect((await call()).status).toBe(409);
    actualHead = head;
    actualRepo = "fork";
    expect((await call()).status).toBe(409);
  });
});
