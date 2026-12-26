import { expect, mock, test } from "bun:test";
import { drizzle } from "drizzle-orm/pg-proxy";
let captured: { sql: string; params: unknown[] } | undefined;
const db = drizzle(async (sql, params) => {
  captured = { sql, params };
  return { rows: [] };
});
mock.module("./client", () => ({ db }));
const { listLatestLinkedReviewsForRepo, listPrReviewHistoryForRepo } =
  await import("./automations");

test("review history links exact owner and chat/session, not mutable session PR or active status", async () => {
  expect(
    await listPrReviewHistoryForRepo({
      userId: "account_a",
      repoOwner: "EntryAgents",
      repoName: "Entry-Agents",
      prNumber: 595,
      limit: 20,
    }),
  ).toEqual({ runs: [], nextCursor: null });
  const q = captured!;
  expect(q.sql).toContain(
    'left join "chats" on ("chats"."id" = "pr_review_runs"."chat_id" and "chats"."session_id" = "pr_review_runs"."session_id")',
  );
  expect(q.sql).toContain('"sessions"."user_id" = "pr_review_runs"."user_id"');
  expect(q.sql).toContain('where ("pr_review_runs"."user_id"');
  expect(q.sql).not.toContain('"sessions"."pr_number"');
  expect(q.sql).not.toContain('"sessions"."status" =');
  expect(q.params).toContain("account_a");
  expect(q.params).toContain("entryagents");
  expect(q.params).toContain(595);
});

test("latest PR review lookup uses exact linked chat across archived workspaces", async () => {
  expect(
    await listLatestLinkedReviewsForRepo({
      userId: "account_a",
      repoOwner: "EntryAgents",
      repoName: "Entry-Agents",
    }),
  ).toEqual(new Map());
  const q = captured!;
  expect(q.sql).toContain('select distinct on ("pr_review_runs"."pr_number")');
  expect(q.sql).toContain('"chats"."id" = "pr_review_runs"."chat_id"');
  expect(q.sql).toContain('"sessions"."user_id" = "pr_review_runs"."user_id"');
  expect(q.sql).not.toContain('"sessions"."pr_number"');
  expect(q.sql).not.toContain('"sessions"."status" =');
  expect(q.params).toContain("account_a");
  expect(q.params).toContain("issue");
});
