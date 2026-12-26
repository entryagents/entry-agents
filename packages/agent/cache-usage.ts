import type { LanguageModelUsage } from "ai";
import {
  extractCacheWriteDetails,
  type CacheWriteDetails,
} from "./cache-write-lifetimes";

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
  // Prefer a reported positive count, but retain an explicit zero if no
  // positive count exists. Missing/invalid fields are not zero evidence.
  let reportedZero = false;
  for (const record of records) {
    const aliases = [
      ...writeAliases(record),
      ...detailsOf(record).flatMap(writeAliases),
    ];
    const count = firstPositive(aliases);
    if (count !== undefined) return count;
    if (aliases.some((value) => tokenCount(value) === 0)) reportedZero = true;
  }
  for (const record of records) {
    const details = detailsOf(record);
    // A reported aggregate, including zero, takes precedence over any
    // contradictory breakdown in this same receipt.
    if (
      [...writeAliases(record), ...details.flatMap(writeAliases)].some(
        (value) => tokenCount(value) !== undefined,
      )
    )
      continue;
    for (const candidate of [record, ...details]) {
      const count = writeTtlTotal(candidate);
      if (count !== undefined && count > 0) return count;
      if (count === 0) reportedZero = true;
    }
  }
  return reportedZero ? 0 : undefined;
}

function extractCounts(
  usage: LanguageModelUsage | undefined,
  providerMetadata: unknown,
): { read: number; write: number | undefined } {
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
  const persistedZero =
    (
      usage as
        | (LanguageModelUsage & { entryReportedCacheWriteZero?: true })
        | undefined
    )?.entryReportedCacheWriteZero === true &&
    usage?.inputTokenDetails?.cacheWriteTokens === 0;
  let write =
    directWrite ?? writeFromRecords(records) ?? (persistedZero ? 0 : undefined);

  // SDK inputTokens is total input, including cached read/write portions.
  // Reject conflicting fallback data rather than clamp it to an invented
  // quantity or bill more input tokens than were reported. Never rewrite a
  // positive provider-normalized counter.
  const total = tokenCount(usage?.inputTokens);
  if (total !== undefined) {
    if (directRead === undefined && read + (directWrite ?? 0) > total) read = 0;
    if (
      directWrite === undefined &&
      write !== undefined &&
      read + write > total
    )
      write = undefined;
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
  return extractReportedCacheWriteTokens(usage, providerMetadata) ?? 0;
}

/** Unlike the legacy numeric display/cost helper, distinguish an explicitly
 * reported zero from missing or invalid provider evidence. SDK-normalized
 * zero alone can be synthesized for missing fields, so it is not sufficient. */
export function extractReportedCacheWriteTokens(
  usage: LanguageModelUsage | undefined,
  providerMetadata?: unknown,
): number | undefined {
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
  const details = extractCacheWriteDetails(
    {
      ...usage,
      inputTokenDetails: {
        ...usage.inputTokenDetails,
        cacheReadTokens: read,
        cacheWriteTokens: write,
      },
    },
    providerMetadata,
    write ?? 0,
  );
  // Keep validated lifetime details separate from the immutable provider
  // raw receipt. This survives a one-step subagent/synthesis handoff but
  // is deliberately not inferred or carried across aggregated steps.
  const {
    entryCacheWriteDetails: priorDetails,
    entryReportedCacheWriteZero: priorZero,
    ...baseUsage
  } = usage as LanguageModelUsage & {
    entryCacheWriteDetails?: CacheWriteDetails;
    entryReportedCacheWriteZero?: true;
  };
  if (
    (read === 0 || currentRead === read) &&
    currentWrite === write &&
    priorZero === (write === 0 ? true : undefined) &&
    JSON.stringify(priorDetails) === JSON.stringify(details) &&
    (usage.cachedInputTokens === read || read === 0)
  )
    return usage;

  const total = tokenCount(usage.inputTokens);
  const enriched = {
    ...baseUsage,
    ...(details ? { entryCacheWriteDetails: details } : {}),
    ...(write === 0 ? { entryReportedCacheWriteZero: true as const } : {}),
    cachedInputTokens: read,
    inputTokenDetails: {
      ...usage.inputTokenDetails,
      cacheReadTokens: read,
      cacheWriteTokens: write,
      // Only reconstruct the missing partition from the SDK's own total
      // and mutually exclusive reported counters; total itself is unchanged.
      ...(total !== undefined && read + (write ?? 0) <= total
        ? { noCacheTokens: total - read - (write ?? 0) }
        : {}),
    },
  };
  return enriched;
}

/** Sum known normalized counts. No positive counts and any unknown
 * constituent means the aggregate zero is not independently established. */
export function addReportedCacheWriteTokenCounts(
  first: number | undefined,
  second: number | undefined,
): number | undefined {
  const a = tokenCount(first);
  const b = tokenCount(second);
  const total = (a ?? 0) + (b ?? 0);
  return total > 0 ? tokenCount(total) : a === 0 && b === 0 ? 0 : undefined;
}

/** A positive aggregate can be a lower bound even when one constituent
 * receipt was omitted. Preserve that fact across DB/JSON handoffs. */
export function isPartialCacheWriteReceipt(
  usage: LanguageModelUsage | undefined,
): boolean {
  return (
    (
      usage as
        | (LanguageModelUsage & { entryCacheWritePartial?: true })
        | undefined
    )?.entryCacheWritePartial === true
  );
}

export type CacheWriteEvidence = {
  tokens: number | undefined;
  complete: boolean;
};

export function summarizeCacheWriteReceipts(
  usages: readonly (LanguageModelUsage | undefined)[],
): CacheWriteEvidence {
  let total = 0;
  let known = 0;
  let missing = 0;
  for (const usage of usages) {
    const reported = extractReportedCacheWriteTokens(usage);
    const input = tokenCount(usage?.inputTokens);
    const read = extractCachedInputTokens(usage);
    const valid =
      reported !== undefined &&
      (input === undefined || read + reported <= input);
    if (!valid) {
      // A proven zero-input step cannot contribute writes. An omitted
      // usage receipt or positive/unknown input still matters for coverage.
      if (input !== 0) missing++;
      continue;
    }
    known++;
    total += reported;
    if (isPartialCacheWriteReceipt(usage)) missing++;
  }
  const complete = known > 0 && missing === 0;
  return {
    tokens: total > 0 ? tokenCount(total) : complete ? 0 : undefined,
    complete,
  };
}

export function cacheWriteEvidenceFields(evidence: CacheWriteEvidence): {
  entryReportedCacheWriteZero?: true;
  entryCacheWritePartial?: true;
} {
  if (evidence.tokens === 0 && evidence.complete)
    return { entryReportedCacheWriteZero: true };
  if (
    evidence.tokens !== undefined &&
    evidence.tokens > 0 &&
    !evidence.complete
  )
    return { entryCacheWritePartial: true };
  return {};
}
