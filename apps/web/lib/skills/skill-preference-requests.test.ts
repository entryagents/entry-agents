import { describe, expect, test } from "bun:test";
import { assertConfirmedGlobalSkillRefs } from "./global-skill-refs";
import { fetchConfirmedSkillPreferences } from "./skill-preference-requests";
import { FetchError } from "../swr";

const oldRefs = [{ source: "fixture/old", skillName: "existing" }];
const nextRefs = [...oldRefs, { source: "fixture/new", skillName: "new" }];

describe("skill replacement receipt", () => {
  test("malformed and mismatched success cannot acknowledge requested edits", () => {
    for (const value of [
      undefined,
      null,
      {},
      [],
      oldRefs,
      nextRefs.toReversed(),
      [...nextRefs, nextRefs[1]],
      [{ source: " fixture/old", skillName: "existing" }, nextRefs[1]],
    ])
      expect(() => assertConfirmedGlobalSkillRefs(value, nextRefs)).toThrow();
    expect(assertConfirmedGlobalSkillRefs(nextRefs, nextRefs)).toEqual(
      nextRefs,
    );
  });

  test("explicit retry performs no-store GET, rejects old list and empty HTTP error, accepts only confirmed target", async () => {
    const original = globalThis.fetch;
    const seen: { url: string; cache?: RequestCache; method?: string }[] = [];
    const replies = [
      Response.json({ preferences: { globalSkillRefs: oldRefs } }),
      Response.json({ error: "" }, { status: 503 }),
      Response.json({ preferences: { globalSkillRefs: nextRefs } }),
    ];
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        seen.push({
          url: String(input),
          cache: init?.cache,
          method: init?.method,
        });
        return replies.shift()!;
      },
      { preconnect: () => {} },
    );
    try {
      await expect(fetchConfirmedSkillPreferences(nextRefs)).rejects.toThrow(
        "did not match",
      );
      await expect(
        fetchConfirmedSkillPreferences(nextRefs),
      ).rejects.toBeInstanceOf(FetchError);
      await expect(fetchConfirmedSkillPreferences(nextRefs)).resolves.toEqual({
        preferences: { globalSkillRefs: nextRefs },
      });
      expect(seen).toEqual(
        Array.from({ length: 3 }, () => ({
          url: "/api/settings/preferences",
          cache: "no-store",
          method: undefined,
        })),
      );
    } finally {
      globalThis.fetch = original;
    }
  });
});
