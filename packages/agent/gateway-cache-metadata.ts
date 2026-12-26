import type { MetadataExtractor } from "@ai-sdk/openai-compatible";
import {
  extractCachedInputTokens,
  extractReportedCacheWriteTokens,
} from "./cache-usage";

import {
  extractCacheWriteDetails,
  hasCacheWriteLifetimeReport,
  type CacheWriteDetails,
} from "./cache-write-lifetimes";

type CacheCounts = {
  read: number;
  write?: number;
  details?: CacheWriteDetails;
  detailReported?: boolean;
};

function cacheCountsFromWire(value: unknown): CacheCounts {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return { read: 0 };
  const frame = value as Record<string, unknown>;
  if (
    frame.error != null ||
    !frame.usage ||
    typeof frame.usage !== "object" ||
    Array.isArray(frame.usage)
  ) {
    return { read: 0 };
  }
  // The SDK calls this hook with the raw JSON before its nested schema drops
  // nonstandard but explicitly reported token counts (e.g. OpenRouter's
  // usage.prompt_tokens_details.cache_write_tokens). Retain counters only.
  const read = extractCachedInputTokens(undefined, frame.usage);
  const write = extractReportedCacheWriteTokens(undefined, frame.usage);
  const wireUsage = frame.usage as Record<string, unknown>;
  const details = extractCacheWriteDetails(
    {
      raw: wireUsage,
      ...(typeof wireUsage.prompt_tokens === "number"
        ? { inputTokens: wireUsage.prompt_tokens }
        : {}),
      inputTokenDetails: { cacheReadTokens: read, cacheWriteTokens: write },
    },
    undefined,
    write ?? 0,
  );
  return {
    read,
    write,
    details,
    detailReported: hasCacheWriteLifetimeReport(wireUsage),
  };
}

function toMetadata({ read, write, details }: CacheCounts) {
  if (read === 0 && write === undefined) return undefined;
  return {
    gateway: {
      ...(read > 0 ? { cacheReadTokens: read } : {}),
      ...(write !== undefined ? { cacheWriteTokens: write } : {}),
      ...(details ? { cacheWriteDetails: details } : {}),
    },
  };
}

/** Shared Entry gateway Chat Completions adapter; do not rewrite response
 * contents, network requests or costs. Streaming usage receipts are
 * cumulative per request, not deltas: preserve max, never sum repetitions. */
export const gatewayCacheUsageMetadataExtractor: MetadataExtractor = {
  async extractMetadata({ parsedBody }) {
    return toMetadata(cacheCountsFromWire(parsedBody));
  },
  createStreamExtractor() {
    let read = 0;
    let write: number | undefined;
    let details: CacheWriteDetails | undefined;
    let detailConflict = false;
    return {
      processChunk(chunk) {
        const counts = cacheCountsFromWire(chunk);
        read = Math.max(read, counts.read);
        if (counts.write === undefined) {
          if (counts.detailReported && write !== undefined) {
            detailConflict = true;
            details = undefined;
          }
          return;
        }
        if (write === undefined || counts.write > write) {
          write = counts.write;
          details = counts.details;
          detailConflict = counts.detailReported === true && !counts.details;
          return;
        }
        if (counts.write !== write || detailConflict) return;
        // The same cumulative total may repeat or omit details. A
        // contradictory explicit split for that total invalidates it.
        if (
          counts.detailReported &&
          (!counts.details ||
            (details &&
              JSON.stringify(details) !== JSON.stringify(counts.details)))
        ) {
          detailConflict = true;
          details = undefined;
        } else if (counts.details) {
          details = counts.details;
        }
      },
      buildMetadata() {
        return toMetadata({ read, write, details });
      },
    };
  },
};
