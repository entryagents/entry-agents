import { beforeEach, expect, mock, test } from "bun:test";
import { usageEvents } from "./schema";
import { normalizeCacheWriteInputTokens } from "@/lib/usage/cache-write";

const inserted: Array<typeof usageEvents.$inferInsert> = [];
mock.module("./client", () => ({
  db: {
    insert: (table: typeof usageEvents) => {
      expect(table).toBe(usageEvents);
      return {
        values: async (row: typeof usageEvents.$inferInsert) => {
          inserted.push(row);
        },
      };
    },
  },
}));
const { recordUsage } = await import("./usage");
beforeEach(() => {
  inserted.length = 0;
});

test("persist cache-write details without adding them again to total prompt input", async () => {
  await recordUsage("fixture", {
    source: "web",
    agentType: "main",
    model: "anthropic/claude-haiku",
    messages: [],
    usage: {
      inputTokens: 2257,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 2244,
      outputTokens: 4,
    },
  });
  expect(inserted[0]).toMatchObject({
    inputTokens: 2257,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 2244,
    outputTokens: 4,
  });
});

test("missing provider evidence and old desktop callers remain nullable; proven zero is distinct", async () => {
  for (const source of ["web", "desktop"] as const) {
    await recordUsage("fixture", {
      source,
      model: "unknown",
      messages: [],
      usage: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 5 },
    });
  }
  await recordUsage("fixture", {
    source: "web",
    model: "reported-zero",
    messages: [],
    usage: {
      inputTokens: 100,
      cachedInputTokens: 20,
      cacheWriteInputTokens: 0,
      outputTokens: 5,
    },
  });
  expect(inserted.map((row) => row.cacheWriteInputTokens)).toEqual([
    null,
    null,
    0,
  ]);
});

test("validate cache partition without inventing counts or double-billing overlapping details", () => {
  for (const bad of [-1, Infinity, NaN, 1.5, 81, null, undefined]) {
    expect(
      normalizeCacheWriteInputTokens({
        inputTokens: 100,
        cachedInputTokens: 20,
        cacheWriteInputTokens: bad,
      }),
    ).toBeNull();
  }
  expect(
    normalizeCacheWriteInputTokens({
      inputTokens: 100,
      cachedInputTokens: 20,
      cacheWriteInputTokens: 80,
    }),
  ).toBe(80);
});
