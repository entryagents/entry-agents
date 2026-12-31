import type { OpenAICompatibleProviderSettings } from "@ai-sdk/openai-compatible";
import type { LanguageModelMiddleware } from "ai";
import {
  extractCachedInputTokens,
  extractReportedCacheWriteTokens,
} from "./cache-usage";
import { extractCacheWriteDetails } from "./cache-write-lifetimes";

type ConvertUsage = NonNullable<
  OpenAICompatibleProviderSettings["convertUsage"]
>;

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function isPresent(value: unknown): boolean {
  return value !== null && value !== undefined;
}

// Input-specific cache counters and native TTL buckets can accompany an
// additive native input total. Do not infer inclusive Chat input from such
// an alias pair, even if its own aggregate happens to agree. Explicit
// canonical Chat totals remain authoritative.
const ADDITIVE_CACHE_KEYS = [
  "cache_read_input_tokens",
  "cacheReadInputTokens",
  "cache_creation_input_tokens",
  "cacheCreationInputTokens",
  "cache_write_input_tokens",
  "cacheWriteInputTokens",
  "cache_creation",
  "cacheCreation",
] as const;
const USAGE_DETAIL_KEYS = [
  "prompt_tokens_details",
  "input_tokens_details",
  "promptTokensDetails",
  "inputTokensDetails",
  "inputTokenDetails",
] as const;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function usageEnvelopes(raw: Record<string, unknown>) {
  return [
    raw,
    record(raw.usage),
    record(raw.usageMetadata),
    record(record(raw.response)?.usage),
    record(record(raw.message)?.usage),
  ].filter((value): value is Record<string, unknown> => value !== undefined);
}

function withDetails(
  raw: Record<string, unknown>,
  detailKeys: readonly string[],
) {
  return usageEnvelopes(raw).flatMap((envelope) => [
    envelope,
    ...detailKeys.flatMap((key) => {
      const detail = record(envelope[key]);
      return detail ? [detail] : [];
    }),
  ]);
}

const READ_KEYS = [
  "cache_read_tokens",
  "cacheReadTokens",
  "prompt_cache_hit_tokens",
  "promptCacheHitTokens",
  "cached_tokens",
  "cachedTokens",
  "cachedInputTokens",
  "cachedPromptTokens",
  "cachedContentTokenCount",
] as const;
const WRITE_KEYS = ["cache_write_tokens", "cacheWriteTokens"] as const;
const OUTPUT_DETAIL_KEYS = [
  "completion_tokens_details",
  "output_tokens_details",
  "completionTokensDetails",
  "outputTokensDetails",
  "outputTokenDetails",
] as const;
const REASONING_KEYS = [
  "reasoning_tokens",
  "reasoningTokens",
  "thoughtsTokenCount",
] as const;

function unambiguousCounts(
  records: readonly Record<string, unknown>[],
  keys: readonly string[],
  max: number,
): boolean {
  const values = records.flatMap((value) =>
    keys.flatMap((key) => (isPresent(value[key]) ? [value[key]] : [])),
  );
  return values.every(
    (value) =>
      count(value) !== undefined &&
      (count(value) ?? 0) <= max &&
      value === values[0],
  );
}

function validAliasWriteLifetimes(
  records: readonly Record<string, unknown>[],
  write: number | undefined,
): boolean {
  let selected: [number, number] | undefined;
  for (const value of records) {
    // These are internal normalized representations, not the established
    // OpenAI Chat wire fields. Never infer a new alias receipt from them.
    if (
      isPresent(value.entryCacheWriteDetails) ||
      isPresent(value.cacheWriteDetails)
    )
      return false;
    if (!isPresent(value.cache_write_tokens_details)) continue;
    const details = record(value.cache_write_tokens_details);
    const short = count(details?.ttl_30m_tokens);
    const long = count(details?.ttl_12h_tokens);
    if (
      short === undefined ||
      long === undefined ||
      !Number.isSafeInteger(short + long) ||
      short + long !== write ||
      (selected && (selected[0] !== short || selected[1] !== long))
    )
      return false;
    selected = [short, long];
  }
  return true;
}

function validAliasPartition(
  raw: Record<string, unknown>,
  input: number,
  output: number,
): boolean {
  const records = withDetails(raw, USAGE_DETAIL_KEYS);
  if (
    usageEnvelopes(raw).some((envelope) =>
      [...USAGE_DETAIL_KEYS, ...OUTPUT_DETAIL_KEYS].some(
        (key) => isPresent(envelope[key]) && !record(envelope[key]),
      ),
    )
  )
    return false;
  if (
    records.some((value) =>
      ADDITIVE_CACHE_KEYS.some((key) => isPresent(value[key])),
    )
  )
    return false;
  if (
    !unambiguousCounts(records, READ_KEYS, input) ||
    !unambiguousCounts(records, WRITE_KEYS, input) ||
    !unambiguousCounts(
      withDetails(raw, OUTPUT_DETAIL_KEYS),
      REASONING_KEYS,
      output,
    )
  )
    return false;
  // Check the same reported counters that Entry's existing enrichment and
  // billing will consume, including alternate details and TTL aggregates.
  const read = extractCachedInputTokens(undefined, raw);
  const write = extractReportedCacheWriteTokens(undefined, raw);
  return (
    Number.isSafeInteger(read + (write ?? 0)) &&
    read + (write ?? 0) <= input &&
    validAliasWriteLifetimes(records, write)
  );
}

function verifiedAliasPair(raw: Record<string, unknown>) {
  const input = count(raw.prompt_tokens);
  const output = count(raw.completion_tokens);
  // Trust valid explicit canonical counters independently. Alternate shapes
  // require a complete pair with an explicit matching total; this excludes
  // native additive/cache or thought-token semantics and incomplete receipts.
  if (input === undefined || output === undefined) {
    const shapes = [
      [raw.input_tokens, raw.output_tokens, raw.total_tokens],
      [raw.promptTokenCount, raw.candidatesTokenCount, raw.totalTokenCount],
    ];
    const reportedShapes = shapes.filter(
      ([i, o]) => isPresent(i) || isPresent(o),
    );
    const pairs = reportedShapes.flatMap(([i, o, total]) => {
      const a = count(i);
      const b = count(o);
      const t = count(total);
      return a !== undefined &&
        b !== undefined &&
        t !== undefined &&
        Number.isSafeInteger(a + b) &&
        a + b === t
        ? [{ input: a, output: b }]
        : [];
    });
    const pair = pairs[0];
    if (
      pair &&
      pairs.length === reportedShapes.length &&
      pairs.every((p) => p.input === pair.input && p.output === pair.output) &&
      [raw.total_tokens, raw.totalTokenCount].every(
        (total) =>
          !isPresent(total) || count(total) === pair.input + pair.output,
      ) &&
      (input === undefined || input === pair.input) &&
      (output === undefined || output === pair.output) &&
      // Do not use an alternate representation to mask a malformed
      // canonical counter, or an explicitly separate reasoning/input sum.
      (!isPresent(raw.prompt_tokens) || input !== undefined) &&
      (!isPresent(raw.completion_tokens) || output !== undefined) &&
      validAliasPartition(raw, pair.input, pair.output) &&
      (raw.thoughtsTokenCount === undefined || raw.thoughtsTokenCount === 0)
    ) {
      return pair;
    }
  }

  return undefined;
}

/** The pinned SDK defaults any missing total inside a usage object to zero.
 * Preserve explicit canonical counters independently, without changing
 * their established cache accounting. Alias recoveries are performed only
 * by the raw-wire middleware below, never by this parsed-schema hook. */
export const convertGatewayChatUsage: ConvertUsage = (usage) => {
  const raw = usage ?? undefined;
  // Retain the SDK's explicit canonical values (even invalid numbers) so the
  // established billing guard can reject malformed receipts without treating
  // them as partially priced. Only missing/null totals stop becoming zero.
  const input = raw?.prompt_tokens ?? undefined;
  const output = raw?.completion_tokens ?? undefined;
  const cacheRead =
    input === undefined
      ? undefined
      : (raw?.prompt_tokens_details?.cached_tokens ?? 0);
  const reasoning =
    output === undefined
      ? undefined
      : (raw?.completion_tokens_details?.reasoning_tokens ?? 0);
  return {
    inputTokens: {
      total: input,
      noCache:
        input !== undefined && cacheRead !== undefined
          ? input - cacheRead
          : undefined,
      cacheRead,
      // The existing metadata extractor and shared cache receipt enrichment
      // preserve explicit write counts and TTL details.
      cacheWrite: undefined,
    },
    outputTokens: {
      total: output,
      text:
        output !== undefined && reasoning !== undefined
          ? output - reasoning
          : undefined,
      reasoning,
    },
    // The SDK parses the usage envelope from JSON using a loose schema.
    // Keep the exact parsed JSON receipt as its default converter does.
    raw: raw as ReturnType<ConvertUsage>["raw"],
  };
};

type ChatUsage = ReturnType<ConvertUsage>;

function wireUsage(frame: unknown): Record<string, unknown> | undefined {
  const envelope = record(frame);
  return envelope?.error == null ? record(envelope?.usage) : undefined;
}

function recoverAliasUsage(
  usage: ChatUsage,
  exactRaw: Record<string, unknown> | undefined,
  providerMetadata: unknown,
): ChatUsage {
  // A complete SDK-normalized canonical receipt never uses this fallback.
  if (
    usage.inputTokens.total !== undefined &&
    usage.outputTokens.total !== undefined
  )
    return usage;
  const parsed = record(usage.raw);
  const pair = exactRaw && verifiedAliasPair(exactRaw);
  const parsedPair = parsed && verifiedAliasPair(parsed);
  if (
    !pair ||
    !parsedPair ||
    pair.input !== parsedPair.input ||
    pair.output !== parsedPair.output
  )
    return usage;

  // The existing cache metadata extractor may preserve earlier cumulative
  // fields omitted by the final frame. Never admit aliases whose cache
  // partitions contradict that exact request's accumulated observations.
  const gateway = record(record(providerMetadata)?.gateway);
  const read =
    count(gateway?.cacheReadTokens) ??
    extractCachedInputTokens(undefined, exactRaw);
  const write =
    count(gateway?.cacheWriteTokens) ??
    extractReportedCacheWriteTokens(undefined, exactRaw);
  if (
    !Number.isSafeInteger(read + (write ?? 0)) ||
    read + (write ?? 0) > pair.input
  )
    return usage;
  const finalRead = extractCachedInputTokens(undefined, exactRaw);
  const finalWrite = extractReportedCacheWriteTokens(undefined, exactRaw);
  // An alias receipt must substantiate every positive cache counter used in
  // its price. Earlier cumulative observations alone cannot prove the final
  // partition; keep ordinary canonical cache accumulation unchanged.
  if (read !== finalRead || write !== finalWrite) return usage;
  if (isPresent(gateway?.cacheWriteDetails)) {
    const finalDetails = extractCacheWriteDetails(
      {
        raw: exactRaw,
        inputTokens: pair.input,
        inputTokenDetails: { cacheReadTokens: read, cacheWriteTokens: write },
      },
      undefined,
      write ?? 0,
    );
    if (
      !finalDetails ||
      JSON.stringify(finalDetails) !==
        JSON.stringify(gateway?.cacheWriteDetails)
    )
      return usage;
  }

  return {
    ...usage,
    inputTokens:
      usage.inputTokens.total === undefined
        ? {
            ...usage.inputTokens,
            total: pair.input,
            noCache: pair.input - read - (write ?? 0),
          }
        : usage.inputTokens,
    outputTokens:
      usage.outputTokens.total === undefined
        ? { ...usage.outputTokens, total: pair.output }
        : usage.outputTokens,
  };
}

/** Chat Completions SDK schema strips nested provider-specific fields before
 * convertUsage. The raw response/chunk hook is the authoritative receipt;
 * do not accept parsed aliases without matching original wire evidence. Raw
 * chunks are forwarded only if the caller explicitly requested them. */
export const gatewayChatUsageReceiptMiddleware: LanguageModelMiddleware = {
  specificationVersion: "v3",
  async wrapGenerate({ doGenerate }) {
    const result = await doGenerate();
    if (result.finishReason.unified === "error" || !result.finishReason.raw)
      return result;
    return {
      ...result,
      usage: recoverAliasUsage(
        result.usage,
        wireUsage(result.response?.body),
        result.providerMetadata,
      ),
    };
  },
  async wrapStream({ model, params }) {
    const requestedRaw = params.includeRawChunks === true;
    const result = await model.doStream({ ...params, includeRawChunks: true });
    let exactRaw: Record<string, unknown> | undefined;
    return {
      ...result,
      stream: result.stream.pipeThrough(
        new TransformStream({
          transform(part, controller) {
            if (part.type === "raw") {
              const candidate = wireUsage(part.rawValue);
              // Keep the exact last usage frame (including empty objects); do
              // not sum repeated cumulative receipts or reuse a prior request.
              if (candidate) exactRaw = candidate;
              if (requestedRaw) controller.enqueue(part);
              return;
            }
            if (
              part.type === "finish" &&
              part.finishReason.unified !== "error" &&
              part.finishReason.raw
            ) {
              controller.enqueue({
                ...part,
                usage: recoverAliasUsage(
                  part.usage,
                  exactRaw,
                  part.providerMetadata,
                ),
              });
              return;
            }
            controller.enqueue(part);
          },
        }),
      ),
    };
  },
};
