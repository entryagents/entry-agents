import { expect, test } from "bun:test";
import {
  mergeReviewHistory,
  decodeReviewHistoryCursor,
  encodeReviewHistoryCursor,
  refreshReviewHistoryTail,
  requireReviewContinuationBoundary,
  validateLoadedReviewContinuation,
  type ReviewHistoryPage,
  type ReviewHistoryRun,
} from "./review-history";

const row = (n: number) =>
  ({
    id: `r-${String(n).padStart(3, "0")}`,
    createdAt: new Date(n * 1000).toISOString(),
  }) as ReviewHistoryRun;
const rows = (start: number, end: number) =>
  Array.from({ length: start - end + 1 }, (_, i) => row(start - i));
function fixture(all: ReviewHistoryRun[]) {
  let calls = 0;
  const page = (cursor: string | null): ReviewHistoryPage => {
    const index =
      cursor === null
        ? 0
        : all.findIndex((r) => r.id === decodeReviewHistoryCursor(cursor)?.id) +
          1;
    const runs = all.slice(index, index + 30);
    return {
      runs,
      nextCursor:
        index + 30 < all.length
          ? encodeReviewHistoryCursor(runs.at(-1)!)
          : null,
    };
  };
  return {
    head: page(null),
    fetch: async (cursor: string) => {
      calls++;
      return page(cursor);
    },
    calls: () => calls,
  };
}
const oldTail = { runs: rows(30, 1), nextCursor: null };
test("fresh page seam retains all 61 authoritative reviews without duplicate or gap", async () => {
  const f = fixture(rows(61, 1));
  const tail = await refreshReviewHistoryTail(f.head, oldTail, f.fetch);
  expect(mergeReviewHistory(tail.runs, f.head.runs).map((r) => r.id)).toEqual(
    rows(61, 1).map((r) => r.id),
  );
  expect(tail.nextCursor).toBeNull();
  expect(f.calls()).toBe(2);
});
test("deleted old tail items never resurrect; changed server record wins", async () => {
  const all = rows(61, 1).filter((r) => !["r-031", "r-015"].includes(r.id));
  const f = fixture(all);
  const tail = await refreshReviewHistoryTail(f.head, oldTail, f.fetch);
  expect(mergeReviewHistory(tail.runs, f.head.runs).map((r) => r.id)).toEqual(
    all.map((r) => r.id),
  );
});
test("large head shifts make a bounded contiguous window with continuation cursor", async () => {
  const f = fixture(rows(150, 1));
  const tail = await refreshReviewHistoryTail(f.head, oldTail, f.fetch);
  expect(mergeReviewHistory(tail.runs, f.head.runs).map((r) => r.id)).toEqual(
    rows(150, 61).map((r) => r.id),
  );
  expect(tail.nextCursor).toBe(encodeReviewHistoryCursor(row(61)));
  expect(f.calls()).toBe(2);
});
test("empty head clears stale history without GET", async () => {
  const f = fixture([]);
  expect(await refreshReviewHistoryTail(f.head, oldTail, f.fetch)).toEqual({
    runs: [],
    nextCursor: null,
  });
  expect(f.calls()).toBe(0);
});
test("rejects invalid repeated pagination cursor", async () => {
  const f = fixture(rows(61, 1));
  await expect(
    refreshReviewHistoryTail(f.head, oldTail, async (cursor) => ({
      runs: rows(31, 2),
      nextCursor: cursor,
    })),
  ).rejects.toThrow("cursor did not advance");
});

test("overlapping or out-of-order continuation is rejected rather than merging stale rows", async () => {
  const f = fixture(rows(61, 1));
  await expect(
    refreshReviewHistoryTail(f.head, oldTail, async () => ({
      runs: [row(61), ...rows(31, 2)],
      nextCursor: encodeReviewHistoryCursor(row(2)),
    })),
  ).rejects.toThrow("cursor did not advance");
  await expect(
    refreshReviewHistoryTail(f.head, oldTail, async () => ({
      runs: [row(30), row(31)],
      nextCursor: null,
    })),
  ).rejects.toThrow("cursor did not advance");
});

test("terminal page rejects unique garbage and mismatched canonical cursor even when target reached", async () => {
  const f = fixture(rows(61, 1));
  const prior = {
    runs: rows(30, 25),
    nextCursor: encodeReviewHistoryCursor(row(25)),
  };
  for (const nextCursor of [
    "unique-garbage",
    encodeReviewHistoryCursor(row(3)),
    encodeURIComponent(
      JSON.stringify({ id: row(2).id, createdAt: row(2).createdAt }),
    ),
  ]) {
    await expect(
      refreshReviewHistoryTail(f.head, prior, async () => ({
        runs: rows(31, 2),
        nextCursor,
      })),
    ).rejects.toThrow("cursor did not advance");
  }
});

test("canonical equal timestamp ties accept server collation and reject duplicate IDs", async () => {
  const timestamp = row(32).createdAt;
  const head = {
    runs: [{ ...row(32), createdAt: timestamp }],
    nextCursor: encodeReviewHistoryCursor(row(32)),
  };
  const older = { ...row(31), createdAt: timestamp };
  const newer = { ...row(33), createdAt: timestamp };
  expect(
    (
      await refreshReviewHistoryTail(head, oldTail, async () => ({
        runs: [older],
        nextCursor: null,
      }))
    ).runs,
  ).toEqual([older]);
  expect(
    (
      await refreshReviewHistoryTail(head, oldTail, async () => ({
        runs: [newer],
        nextCursor: null,
      }))
    ).runs,
  ).toEqual([newer]);
  await expect(
    refreshReviewHistoryTail(head, oldTail, async () => ({
      runs: [head.runs[0]!],
      nextCursor: null,
    })),
  ).rejects.toThrow("cursor did not advance");
});

test("ten discoveries retain exactly previously loaded depth plus each genuine displacement", async () => {
  let tail: ReviewHistoryPage = {
    runs: rows(970, 941),
    nextCursor: encodeReviewHistoryCursor(row(941)),
  };
  let calls = 0;
  for (let n = 1001; n <= 1010; n++) {
    const f = fixture(rows(n, 1));
    tail = await refreshReviewHistoryTail(f.head, tail, f.fetch);
    calls += f.calls();
    expect(tail.runs.map((r) => r.id)).toEqual(
      rows(n - 30, 941).map((r) => r.id),
    );
    expect(tail.nextCursor).toBe(encodeReviewHistoryCursor(row(941)));
  }
  expect(tail.runs).toHaveLength(40);
  expect(calls).toBe(20);
});

test("deleted oldest target trims extra page and produces a cursor at last retained row", async () => {
  const f = fixture(rows(1001, 1).filter((r) => r.id !== row(941).id));
  const old = {
    runs: rows(970, 941),
    nextCursor: encodeReviewHistoryCursor(row(941)),
  };
  const tail = await refreshReviewHistoryTail(f.head, old, f.fetch);
  expect(tail.runs.map((r) => r.id)).toEqual(rows(971, 942).map((r) => r.id));
  expect(tail.nextCursor).toBe(encodeReviewHistoryCursor(row(942)));
});

test("manual Load older validates canonical cursor and continuation without retaining malformed rows", () => {
  const loaded = rows(60, 31);
  const cursor = encodeReviewHistoryCursor(row(31));
  const boundary = requireReviewContinuationBoundary(cursor, loaded);
  expect(() =>
    requireReviewContinuationBoundary("unique-garbage", loaded),
  ).toThrow();
  const wrong = encodeReviewHistoryCursor(row(32));
  expect(() =>
    requireReviewContinuationBoundary(wrong, loaded, {
      runs: loaded,
      nextCursor: wrong,
    }),
  ).toThrow();
  expect(() =>
    requireReviewContinuationBoundary(
      encodeReviewHistoryCursor(row(1)),
      loaded,
    ),
  ).toThrow();
  expect(() =>
    validateLoadedReviewContinuation(
      { runs: rows(30, 1), nextCursor: null },
      boundary,
      loaded,
    ),
  ).not.toThrow();
  expect(() =>
    validateLoadedReviewContinuation(
      { runs: rows(30, 1), nextCursor: "garbage" },
      boundary,
      loaded,
    ),
  ).toThrow();
  expect(() =>
    validateLoadedReviewContinuation(
      { runs: [row(31)], nextCursor: null },
      boundary,
      loaded,
    ),
  ).toThrow();
});
