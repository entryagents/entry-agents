import { describe, expect, test } from "bun:test";
import { addUsage, formatQuota, getQuota, setLimit } from "./quota";

describe("workspace quota", () => {
  test("adds usage until limit", () => {
    expect(addUsage("u1", 60)).toBe(false);
  });
});
