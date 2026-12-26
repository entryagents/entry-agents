import type { MetadataExtractor } from "@ai-sdk/openai-compatible";
import {
  extractCachedInputTokens,
  extractCacheWriteTokens,
} from "./cache-usage";

type CacheCounts = { read: number; write: number };

function cacheCountsFromWire(value: unknown): CacheCounts {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return { read: 0, write: 0 };
  const frame = value as Record<string, unknown>;
  if (
    frame.error != null ||
    !frame.usage ||
    typeof frame.usage !== "object" ||
    Array.isArray(frame.usage)
  ) {
    return { read: 0, write: 0 };
  }
  // The SDK calls this hook with the raw JSON before its nested schema drops
  // nonstandard but explicitly reported token counts (e.g. OpenRouter's
  // usage.prompt_tokens_details.cache_write_tokens). Retain counters only.
  return {
    read: extractCachedInputTokens(undefined, frame.usage),
    write: extractCacheWriteTokens(undefined, frame.usage),
  };
}

function toMetadata({ read, write }: CacheCounts) {
  if (read === 0 && write === 0) return undefined;
  return {
    gateway: {
      ...(read > 0 ? { cacheReadTokens: read } : {}),
      ...(write > 0 ? { cacheWriteTokens: write } : {}),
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
    let write = 0;
    return {
      processChunk(chunk) {
        const counts = cacheCountsFromWire(chunk);
        read = Math.max(read, counts.read);
        write = Math.max(write, counts.write);
      },
      buildMetadata() {
        return toMetadata({ read, write });
      },
    };
  },
};
