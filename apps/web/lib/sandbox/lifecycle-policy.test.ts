import { describe, expect, test } from "bun:test";
import { getLifecycleRunLimits } from "./lifecycle-policy";
import { getMigrationRetryBackoffMs } from "./migration-backoff";

describe("deterministic lifecycle policy", () => {
  test("new resource profiles retain their exact limits and legacy inputs use bounded Hobby limits", () => {
    expect(getLifecycleRunLimits("standard")).toEqual({
      maxIterations: 60,
      maxDurationMs: 6 * 60 * 60 * 1000,
    });
    expect(getLifecycleRunLimits("hobby")).toEqual({
      maxIterations: 12,
      maxDurationMs: 2 * 60 * 60 * 1000,
    });
    expect(getLifecycleRunLimits()).toEqual(getLifecycleRunLimits("hobby"));
  });
  test("profile and migration policy are unaffected by mutable environment", () => {
    const original = process.env.OPEN_AGENTS_RESOURCE_PROFILE;
    try {
      process.env.OPEN_AGENTS_RESOURCE_PROFILE = "hobby";
      expect(getLifecycleRunLimits("standard").maxIterations).toBe(60);
      process.env.OPEN_AGENTS_RESOURCE_PROFILE = "standard";
      expect(getLifecycleRunLimits("hobby").maxIterations).toBe(12);
      expect([1, 2, 3, 4, 5].map(getMigrationRetryBackoffMs)).toEqual([
        30000, 60000, 120000, 120000, 120000,
      ]);
    } finally {
      if (original === undefined)
        delete process.env.OPEN_AGENTS_RESOURCE_PROFILE;
      else process.env.OPEN_AGENTS_RESOURCE_PROFILE = original;
    }
  });
});
