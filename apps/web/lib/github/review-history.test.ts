import { expect, test } from "bun:test";
import {
  buildReviewChatHref,
  buildReviewHistoryHref,
  decodeReviewHistoryCursor,
  encodeReviewHistoryCursor,
  mergeReviewHistory,
  parseReviewPrNumber,
  reviewRevisionState,
  type ReviewHistoryRun,
} from "./review-history";

test("review history uses the exact canonical chat and scoped PR URL", () => {
  expect(buildReviewChatHref("chat_archived")).toBe("/chats/chat_archived");
  expect(buildReviewHistoryHref("EntryAgents", "entry-agents", 595)).toBe(
    "/github/EntryAgents/entry-agents?tab=reviews&pr=595",
  );
  expect(parseReviewPrNumber("595")).toBe(595);
  for (const invalid of ["0", "-1", "1.2", "1e2", "", "9999999999"])
    expect(parseReviewPrNumber(invalid)).toBeNull();
});

test("cursor roundtrip survives URL query encoding and rejects malformed values", () => {
  const cursor = { id: "review_abc", createdAt: "2026-12-25T10:20:30.123Z" };
  const query = new URLSearchParams({
    cursor: encodeReviewHistoryCursor(cursor),
  });
  expect(
    decodeReviewHistoryCursor(new URLSearchParams(String(query)).get("cursor")),
  ).toEqual(cursor);
  for (const value of [
    "bad",
    "%",
    JSON.stringify({ id: "a", createdAt: "bad" }),
    JSON.stringify({ id: "", createdAt: cursor.createdAt }),
  ])
    expect(decodeReviewHistoryCursor(value)).toBeNull();
});

test("stale and closed revisions are distinguished from unavailable live metadata", () => {
  const run = { headSha: "a" };
  expect(reviewRevisionState(run)).toBe("unknown");
  expect(reviewRevisionState(run, { headSha: "a", state: "open" })).toBe(
    "current",
  );
  expect(reviewRevisionState(run, { headSha: "b", state: "open" })).toBe(
    "stale",
  );
  expect(reviewRevisionState(run, { headSha: "a", state: "merged" })).toBe(
    "closed",
  );
});

test("pagination merges older archived chat rows and refreshes existing run state without duplicate", () => {
  const run = (id: string, createdAt: string, status = "completed") =>
    ({
      id,
      createdAt,
      status,
      chatId: "chat_" + id,
      sessionStatus: "archived",
    }) as ReviewHistoryRun;
  const old = run("older", "2026-12-23T12:00:00.000Z");
  const first = run("new", "2026-12-25T12:00:00.000Z", "running");
  const refreshed = { ...first, status: "completed" };
  expect(mergeReviewHistory([first, old], [refreshed])).toEqual([
    refreshed,
    old,
  ]);
});
