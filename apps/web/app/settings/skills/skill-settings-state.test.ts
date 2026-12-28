import { describe, expect, test } from "bun:test";
import { readInstalledSkills } from "./skill-settings-state";
import { FetchError } from "@/lib/swr";

describe("installed skill replacement safety", () => {
  const verified = { loading: false, hasError: false, writeUncertain: false };
  const saved = [{ source: "fixture/original", skillName: "existing" }];

  test("unknown and malformed lists never become verified empty lists", () => {
    for (const value of [
      undefined,
      null,
      false,
      {},
      [null],
      [{ source: "no-slash", skillName: "x" }],
      [{ source: "a/b", skillName: "" }],
    ]) {
      expect(readInstalledSkills(value, verified)).toBeNull();
    }
    expect(readInstalledSkills([], verified)).toEqual([]);
    expect(readInstalledSkills(saved, verified)).toEqual(saved);
  });

  test("blocks stale cached lists, loading and uncertain writes", () => {
    for (const state of [
      { ...verified, loading: true },
      { ...verified, hasError: true },
      { ...verified, hasError: Boolean(new FetchError("", 503)) },
      { ...verified, writeUncertain: true },
    ]) {
      expect(readInstalledSkills(saved, state)).toBeNull();
      expect(readInstalledSkills([], state)).toBeNull();
    }
    const refreshed = readInstalledSkills(saved, verified);
    expect(refreshed).not.toBeNull();
    expect([
      ...(refreshed ?? []),
      { source: "fixture/new", skillName: "new" },
    ]).toEqual([...saved, { source: "fixture/new", skillName: "new" }]);
    expect(saved).toEqual([
      { source: "fixture/original", skillName: "existing" },
    ]);
  });
});
