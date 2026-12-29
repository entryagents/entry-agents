import { expect, test } from "bun:test";
import {
  filterInteractiveHistory,
  shouldShowStandaloneHistory,
} from "./interactive-history";

const mixedCache = [
  { id: "active", kind: "interactive", status: "running" },
  { id: "review", kind: "pr_review", status: "running" },
  { id: "automation", kind: "automation", status: "completed" },
  { id: "archive", kind: "interactive", status: "archived" },
  { id: "old-review", kind: "pr_review", status: "archived" },
  { id: "old-automation", kind: "automation", status: "archived" },
  { id: "desktop-1", kind: "interactive", status: "running" },
  { id: "unknown", status: "running" },
];

test("normal chat list excludes managed/desktop/unknown rows even from stale cached data", () => {
  expect(filterInteractiveHistory(mixedCache).map(({ id }) => id)).toEqual([
    "active",
    "archive",
  ]);
  expect(
    filterInteractiveHistory(mixedCache, "active").map(({ id }) => id),
  ).toEqual(["active"]);
  expect(
    filterInteractiveHistory(mixedCache, "archived").map(({ id }) => id),
  ).toEqual(["archive"]);
});

test("archive navigation remains reachable without standalone active chats", () => {
  expect(shouldShowStandaloneHistory(0, 1)).toBe(true);
  expect(shouldShowStandaloneHistory(0, 30)).toBe(true);
  expect(shouldShowStandaloneHistory(1, 0)).toBe(true);
  expect(shouldShowStandaloneHistory(1, 1)).toBe(true);
  expect(shouldShowStandaloneHistory(0, 0)).toBe(false);
});
