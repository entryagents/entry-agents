import type { LanguageModelUsage } from "ai";

type UsageRecord = Record<string, unknown>;

function asRecord(value: unknown): UsageRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as UsageRecord)
    : null;
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function firstPositive(values: readonly unknown[]): number | undefined {
  for (const value of values) {
    const count = tokenCount(value);
    if (count !== undefined && count > 0) return count;
  }
  return undefined;
}

const PROVIDER_NAMESPACES = [
  "deepseek",
  "openai",
  "openaiCompatible",
  "anthropic",
  "google",
  "gateway",
] as const;
const DETAILS_FIELDS = [
  "prompt_tokens_details",
  "input_tokens_details",
  "promptTokensDetails",
  "inputTokensDetails",
  "inputTokenDetails",
] as const;

function appendUsageRecords(records: UsageRecord[], node: unknown): void {
  const record = asRecord(node);
  if (!record) return;
  records.push(record);
  for (const candidate of [
    record.usage,
    record.usageMetadata,
    asRecord(record.response)?.usage,
    asRecord(record.message)?.usage,
  ]) {
    const nested = asRecord(candidate);
    if (nested) records.push(nested);
  }
}

/** Only inspect known usage envelopes, not arbitrary metadata/logs. Raw
 * provider usage in SDK v6 is a separate field from providerMetadata. */
function usageRecords(
  usage: LanguageModelUsage | undefined,
  providerMetadata: unknown,
): UsageRecord[] {
  const records: UsageRecord[] = [];
  appendUsageRecords(records, usage?.raw);
  appendUsageRecords(records, providerMetadata);
  const metadata = asRecord(providerMetadata);
  if (metadata) {
    for (const namespace of PROVIDER_NAMESPACES) {
      appendUsageRecords(records, metadata[namespace]);
    }
  }
  return records;
}

function detailsOf(record: UsageRecord): UsageRecord[] {
  return DETAILS_FIELDS.flatMap((key) => {
    const details = asRecord(record[key]);
    return details ? [details] : [];
  });
}

function readAliases(record: UsageRecord): unknown[] {
  return [
    record.cache_read_input_tokens,
    record.cacheReadInputTokens,
    record.cache_read_tokens,
    record.cacheReadTokens,
    record.prompt_cache_hit_tokens,
    record.promptCacheHitTokens,
    record.cached_tokens,
    record.cachedTokens,
    record.cachedInputTokens,
    record.cachedPromptTokens,
    record.cachedContentTokenCount,
  ];
}

function writeAliases(record: UsageRecord): unknown[] {
  return [
    record.cache_creation_input_tokens,
    record.cacheCreationInputTokens,
    record.cache_write_input_tokens,
    record.cacheWriteInputTokens,
    record.cache_write_tokens,
    record.cacheWriteTokens,
  ];
}

/** Only sum complete, explicitly reported disjoint TTL buckets. Never infer
 * writes from uncached tokens or combine aliases/alternating representations.
 * Sources: OpenAI prompt caching docs and Anthropic prompt caching docs. */
function writeTtlTotal(record: UsageRecord): number | undefined {
  const openai = asRecord(record.cache_write_tokens_details);
  const anthropic = asRecord(record.cache_creation);
  const pairs = [
    [openai?.ttl_30m_tokens, openai?.ttl_12h_tokens],
    [
      anthropic?.ephemeral_5m_input_tokens,
      anthropic?.ephemeral_1h_input_tokens,
    ],
  ];
  for (const [short, long] of pairs) {
    const first = tokenCount(short);
    const second = tokenCount(long);
    if (first !== undefined && second !== undefined) {
      return tokenCount(first + second);
    }
  }
  return undefined;
}

function readFromRecords(records: readonly UsageRecord[]): number | undefined {
  for (const record of records) {
    const count = firstPositive([
      ...readAliases(record),
      ...detailsOf(record).flatMap(readAliases),
    ]);
    if (count !== undefined) return count;
  }
  return undefined;
}

function writeFromRecords(records: readonly UsageRecord[]): number | undefined {
  // Aggregate aliases are alternate representations of the same tokens.
  // Prefer an actual positive aggregate over any TTL breakdown.
  for (const record of records) {
    const count = firstPositive([
      ...writeAliases(record),
      ...detailsOf(record).flatMap(writeAliases),
    ]);
    if (count !== undefined) return count;
  }
  for (const record of records) {
    for (const candidate of [record, ...detailsOf(record)]) {
      // An explicit aggregate of zero must not be replaced by a contradictory
      // breakdown in that same receipt.
      if (
        [...writeAliases(record), ...writeAliases(candidate)].some(
          (value) => tokenCount(value) !== undefined,
        )
      )
        continue;
      const count = writeTtlTotal(candidate);
      if (count !== undefined && count > 0) return count;
    }
  }
  return undefined;
}

function extractCounts(
  usage: LanguageModelUsage | undefined,
  providerMetadata: unknown,
): { read: number; write: number } {
  // Current SDKs sometimes normalize missing fields to zero; retain a
  // positive direct counter first, then consider explicitly reported raw
  // counts. No addition across usage/metadata aliases.
  const directRead = firstPositive([
    usage?.inputTokenDetails?.cacheReadTokens,
    usage?.cachedInputTokens,
  ]);
  const directWrite = firstPositive([
    usage?.inputTokenDetails?.cacheWriteTokens,
  ]);
  const records = usageRecords(usage, providerMetadata);
  let read = directRead ?? readFromRecords(records) ?? 0;
  let write = directWrite ?? writeFromRecords(records) ?? 0;

  // SDK inputTokens is total input, including cached read/write portions.
  // Reject conflicting fallback data rather than clamp it to an invented
  // quantity or bill more input tokens than were reported. Never rewrite a
  // positive provider-normalized counter.
  const total = tokenCount(usage?.inputTokens);
  if (total !== undefined) {
    if (directRead === undefined && read + (directWrite ?? 0) > total) read = 0;
    if (directWrite === undefined && read + write > total) write = 0;
  }
  return { read, write };
}

export function extractCachedInputTokens(
  usage: LanguageModelUsage | undefined,
  providerMetadata?: unknown,
): number {
  return extractCounts(usage, providerMetadata).read;
}

export function extractCacheWriteTokens(
  usage: LanguageModelUsage | undefined,
  providerMetadata?: unknown,
): number {
  return extractCounts(usage, providerMetadata).write;
}

export function enrichUsageWithProviderCache(
  usage: LanguageModelUsage | undefined,
  providerMetadata?: unknown,
): LanguageModelUsage | undefined {
  if (!usage) return usage;
  const { read, write } = extractCounts(usage, providerMetadata);
  const currentRead = usage.inputTokenDetails?.cacheReadTokens;
  const currentWrite = usage.inputTokenDetails?.cacheWriteTokens;
  if (
    (read === 0 || currentRead === read) &&
    (write === 0 || currentWrite === write) &&
    (usage.cachedInputTokens === read || read === 0)
  )
    return usage;

  const total = tokenCount(usage.inputTokens);
  return {
    ...usage,
    cachedInputTokens: read,
    inputTokenDetails: {
      ...usage.inputTokenDetails,
      cacheReadTokens: read,
      cacheWriteTokens: write,
      // Only reconstruct the missing partition from the SDK's own total
      // and mutually exclusive reported counters; total itself is unchanged.
      ...(total !== undefined && read + write <= total
        ? { noCacheTokens: total - read - write }
        : {}),
    },
  };
}
