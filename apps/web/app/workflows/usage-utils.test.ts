import { expect, test } from "bun:test";
import type { LanguageModelUsage } from "ai";
import {
  enrichUsageWithProviderCache,
  extractReportedCacheWriteTokens,
  isPartialCacheWriteReceipt,
} from "@entry-agents/agent/cache-usage";
import {
  addLanguageModelUsage,
  reconcileAggregateCacheUsage,
  sumReportedCacheWrites,
} from "./usage-utils";

test("cache-write aggregate preserves unknown versus explicitly reported zero", () => {
  expect(sumReportedCacheWrites([])).toBeUndefined();
  expect(sumReportedCacheWrites([undefined, undefined])).toBeUndefined();
  expect(sumReportedCacheWrites([0, undefined])).toBeUndefined();
  expect(sumReportedCacheWrites([undefined, 0])).toBeUndefined();
  expect(sumReportedCacheWrites([0, 0])).toBe(0);
  expect(sumReportedCacheWrites([10, undefined, 20, 0])).toBe(30);
});

function step(write?: number): LanguageModelUsage {
  const usage: LanguageModelUsage = {
    inputTokens: 1000,
    outputTokens: 10,
    totalTokens: 1010,
    inputTokenDetails: {
      noCacheTokens: 900,
      cacheReadTokens: 100,
      cacheWriteTokens: undefined,
    },
    outputTokenDetails: { textTokens: 10, reasoningTokens: 0 },
  };
  return enrichUsageWithProviderCache(
    usage,
    write === undefined ? undefined : { gateway: { cacheWriteTokens: write } },
  )!;
}

test("SDK aggregate does not misapply last-step zero to earlier missing receipts", () => {
  const total: LanguageModelUsage = {
    ...step(0),
    inputTokens: 2000,
    outputTokens: 20,
    totalTokens: 2020,
    raw: { input_tokens_details: { cache_write_tokens: 0 } },
  };
  const reconciled = reconcileAggregateCacheUsage(total, [step(), step(0)]);
  expect(reconciled.inputTokens).toBe(2000);
  expect(reconciled.totalTokens).toBe(2020);
  expect(reconciled.inputTokenDetails.cacheWriteTokens).toBeUndefined();
  expect(extractReportedCacheWriteTokens(reconciled)).toBeUndefined();
  expect(reconciled.raw).toBeUndefined();
  const confirmed = reconcileAggregateCacheUsage(total, [step(0), step(0)]);
  const serialized = JSON.stringify(confirmed);
  expect(extractReportedCacheWriteTokens(JSON.parse(serialized))).toBe(0);
});

test("SDK aggregate writes are a lower bound from validated per-step receipts, never SDK summed fallback", () => {
  const total: LanguageModelUsage = {
    ...step(800),
    inputTokens: 2000,
    outputTokens: 20,
    totalTokens: 2020,
  };
  const partial = reconcileAggregateCacheUsage(total, [step(300), step()]);
  expect(partial.inputTokenDetails).toEqual({
    cacheReadTokens: 200,
    cacheWriteTokens: 300,
    noCacheTokens: 1500,
  });
  expect(partial.inputTokens).toBe(total.inputTokens);
  expect(partial.totalTokens).toBe(total.totalTokens);
  expect(isPartialCacheWriteReceipt(partial)).toBe(true);
  const expanded = addLanguageModelUsage(partial, step(200));
  expect(expanded.inputTokenDetails.cacheWriteTokens).toBe(500);
  expect(isPartialCacheWriteReceipt(expanded)).toBe(true);
  expect(
    reconcileAggregateCacheUsage(total, []).inputTokenDetails.cacheWriteTokens,
  ).toBeUndefined();
});
