import type { LanguageModelUsage } from "ai";
import {
  addReportedCacheWriteTokenCounts,
  summarizeCacheWriteReceipts,
  cacheWriteEvidenceFields,
  extractCachedInputTokens,
} from "@entry-agents/agent/cache-usage";

/** Positive counts are known reported writes; zero is only known if every
 * component explicitly reported zero. Unknown plus zero remains unknown. */
export function sumReportedCacheWrites(
  counts: readonly (number | undefined)[],
): number | undefined {
  return counts.length === 0
    ? undefined
    : counts.slice(1).reduce(addReportedCacheWriteTokenCounts, counts[0]);
}

/**
 * Add two LanguageModelUsage objects together.
 * Pure function with no step overhead - safe to call in loop.
 */
export function addLanguageModelUsage(
  usage1: LanguageModelUsage,
  usage2: LanguageModelUsage,
): LanguageModelUsage {
  function addTokenCounts(
    tokenCount1: number | undefined,
    tokenCount2: number | undefined,
  ): number | undefined {
    if (tokenCount1 == null && tokenCount2 == null) {
      return undefined;
    }
    return (tokenCount1 ?? 0) + (tokenCount2 ?? 0);
  }

  const evidence = summarizeCacheWriteReceipts([usage1, usage2]);
  return {
    ...cacheWriteEvidenceFields(evidence),
    inputTokens: addTokenCounts(usage1.inputTokens, usage2.inputTokens),
    inputTokenDetails: {
      noCacheTokens: addTokenCounts(
        usage1.inputTokenDetails?.noCacheTokens,
        usage2.inputTokenDetails?.noCacheTokens,
      ),
      cacheReadTokens: addTokenCounts(
        usage1.inputTokenDetails?.cacheReadTokens,
        usage2.inputTokenDetails?.cacheReadTokens,
      ),
      cacheWriteTokens: evidence.tokens,
    },
    outputTokens: addTokenCounts(usage1.outputTokens, usage2.outputTokens),
    outputTokenDetails: {
      textTokens: addTokenCounts(
        usage1.outputTokenDetails?.textTokens,
        usage2.outputTokenDetails?.textTokens,
      ),
      reasoningTokens: addTokenCounts(
        usage1.outputTokenDetails?.reasoningTokens,
        usage2.outputTokenDetails?.reasoningTokens,
      ),
    },
    totalTokens: addTokenCounts(usage1.totalTokens, usage2.totalTokens),
    reasoningTokens: addTokenCounts(
      usage1.reasoningTokens,
      usage2.reasoningTokens,
    ),
    cachedInputTokens: addTokenCounts(
      usage1.cachedInputTokens,
      usage2.cachedInputTokens,
    ),
  };
}

/** SDK totalUsage is aggregate across model steps. Last-step metadata is
 * not aggregate evidence; only per-step validated receipts may establish
 * write counts. Keep SDK total input/output and use known read/write as a
 * partition of total rather than adding tokens to that total. */
export function reconcileAggregateCacheUsage(
  total: LanguageModelUsage,
  receipts: readonly (LanguageModelUsage | undefined)[],
): LanguageModelUsage {
  const evidence = summarizeCacheWriteReceipts(receipts);
  const input = total.inputTokens;
  const reportedRead = receipts.reduce(
    (sum, receipt) => sum + extractCachedInputTokens(receipt),
    0,
  );
  const normalizedRead =
    total.inputTokenDetails?.cacheReadTokens ?? total.cachedInputTokens ?? 0;
  const read = Math.max(reportedRead, normalizedRead);
  const validPartition =
    input === undefined ||
    (Number.isSafeInteger(input) && read + (evidence.tokens ?? 0) <= input);
  const safeEvidence = validPartition
    ? evidence
    : { tokens: undefined, complete: false };
  // SDK aggregates may inherit raw/last-step receipt data. It must not
  // persist as evidence for the merged totals, nor carry one step's TTL.
  const {
    raw: _raw,
    entryCacheWriteDetails: _details,
    entryReportedCacheWriteZero: _zero,
    entryCacheWritePartial: _partial,
    ...base
  } = total as LanguageModelUsage & {
    entryCacheWriteDetails?: unknown;
    entryReportedCacheWriteZero?: true;
    entryCacheWritePartial?: true;
  };
  return {
    ...base,
    ...cacheWriteEvidenceFields(safeEvidence),
    cachedInputTokens: read,
    inputTokenDetails: {
      ...total.inputTokenDetails,
      cacheReadTokens: read,
      cacheWriteTokens: safeEvidence.tokens,
      ...(input !== undefined && read + (safeEvidence.tokens ?? 0) <= input
        ? { noCacheTokens: input - read - (safeEvidence.tokens ?? 0) }
        : {}),
    },
  };
}
