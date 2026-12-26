import { expect, mock, test } from "bun:test";
let authenticated = true;
const list = mock(async (_params: Record<string, unknown>) => ({
  runs: [
    { id: "review_1", chatId: "chat_archived", sessionStatus: "archived" },
  ],
  nextCursor: null,
}));
mock.module("@/app/api/chat/_lib/chat-context", () => ({
  requireAuthenticatedUser: async () =>
    authenticated
      ? { ok: true, userId: "account_a" }
      : {
          ok: false,
          response: Response.json({ error: "Unauthorized" }, { status: 401 }),
        },
}));
mock.module("@/lib/db/automations", () => ({
  listPrReviewHistoryForRepo: list,
}));
const { GET } = await import("./route");
const request = (query: string) =>
  new Request("https://example.test/api/github/pr-reviews/runs?" + query);
test("review history endpoint scopes exact archived chat and PR to authenticated owner", async () => {
  authenticated = true;
  list.mockClear();
  const response = await GET(
    request("owner=EntryAgents&repo=entry-agents&pr=595&limit=20"),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({
    runs: [
      { id: "review_1", chatId: "chat_archived", sessionStatus: "archived" },
    ],
    nextCursor: null,
  });
  expect(list).toHaveBeenCalledWith({
    userId: "account_a",
    repoOwner: "EntryAgents",
    repoName: "entry-agents",
    prNumber: 595,
    cursor: null,
    limit: 20,
  });
});
test("bad history filters and unauthorized requests cannot query storage", async () => {
  list.mockClear();
  authenticated = true;
  for (const query of [
    "owner=a/b&repo=b",
    "owner=a&repo=b&pr=0",
    "owner=a&repo=b&cursor=invalid",
    "owner=a&repo=b&limit=51",
  ])
    expect((await GET(request(query))).status).toBe(400);
  authenticated = false;
  expect((await GET(request("owner=a&repo=b"))).status).toBe(401);
  expect(list).not.toHaveBeenCalled();
  authenticated = true;
});
