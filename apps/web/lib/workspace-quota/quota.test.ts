import { describe, expect, test } from "bun:test";
import {
  addUsage,
  formatQuota,
  getQuota,
  remainingQuota,
  resetQuota,
  setLimit,
} from "./quota";

describe("workspace quota", () => {
  test("adds usage until limit", () => {
    const user = "quota-limit";
    setLimit(user, 100);
    expect(addUsage(user, 60)).toBe(true);
    // The original expected rejection is valid once the fixture has actually
    // consumed 60 of its 100 bytes, rather than an empty default 100 MiB quota.
    expect(addUsage(user, 60)).toBe(false);
    expect(getQuota(user).usedBytes).toBe(60);
    expect(remainingQuota(user)).toBe(40);
    expect(addUsage(user, 40)).toBe(true);
    expect(addUsage(user, 1)).toBe(false);
    expect(formatQuota(user)).toBe("100 / 100 (100%)");
  });

  test("new users have a 100 MiB limit, and quota is isolated by user", () => {
    expect(getQuota("fresh-a")).toEqual({
      userId: "fresh-a",
      usedBytes: 0,
      limitBytes: 100 * 1024 * 1024,
    });
    expect(addUsage("fresh-a", 60)).toBe(true);
    expect(getQuota("fresh-b").usedBytes).toBe(0);
  });

  test("invalid increments never reduce or corrupt stored usage", () => {
    const user = "quota-invalid";
    expect(addUsage(user, 10)).toBe(true);
    for (const invalid of [
      -1,
      NaN,
      Infinity,
      0.2,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(addUsage(user, invalid)).toBe(false);
      expect(getQuota(user).usedBytes).toBe(10);
    }
    for (const invalid of [-2, NaN, Infinity, 0.2]) {
      expect(() => setLimit(user, invalid)).toThrow(RangeError);
      expect(getQuota(user).limitBytes).toBe(100 * 1024 * 1024);
    }
  });

  test("reset restores the default quota with no usage", () => {
    const user = "quota-reset";
    setLimit(user, 100);
    expect(addUsage(user, 60)).toBe(true);
    resetQuota(user);
    expect(getQuota(user)).toEqual({
      userId: user,
      usedBytes: 0,
      limitBytes: 100 * 1024 * 1024,
    });
  });

  test("reads cannot mutate quota, and zero limit has a finite usage display", () => {
    const user = "quota-defensive";
    setLimit(user, 0);
    expect(addUsage(user, 1)).toBe(false);
    expect(formatQuota(user)).toBe("0 / 0 (0%)");
    getQuota(user).limitBytes = 100;
    expect(getQuota(user).limitBytes).toBe(0);
  });
});
