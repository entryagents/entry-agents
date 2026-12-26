import { expect, test } from "bun:test";
import { sumReportedCacheWrites } from "./usage-utils";

test("cache-write aggregate preserves unknown versus explicitly reported zero", () => {
  expect(sumReportedCacheWrites([])).toBeUndefined();
  expect(sumReportedCacheWrites([undefined, undefined])).toBeUndefined();
  expect(sumReportedCacheWrites([0, undefined])).toBeUndefined();
  expect(sumReportedCacheWrites([undefined, 0])).toBeUndefined();
  expect(sumReportedCacheWrites([0, 0])).toBe(0);
  expect(sumReportedCacheWrites([10, undefined, 20, 0])).toBe(30);
});
