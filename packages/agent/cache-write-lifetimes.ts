export type CacheWriteLifetime = "5m" | "1h" | "30m" | "12h";
export type CacheWriteDetails =
  | { "5m": number; "1h": number }
  | { "30m": number; "12h": number };

type UsageRecord = Record<string, unknown>;

function record(value: unknown): UsageRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as UsageRecord)
    : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function pair(
  a: unknown,
  b: unknown,
  first: "5m" | "30m",
): CacheWriteDetails | undefined {
  const short = count(a);
  const long = count(b);
  if (
    short === undefined ||
    long === undefined ||
    !Number.isSafeInteger(short + long)
  )
    return undefined;
  return first === "5m"
    ? { "5m": short, "1h": long }
    : { "30m": short, "12h": long };
}

/** Only an exact complete lifetime pair matching the aggregate is billable.
 * The two families are alternative provider representations, never additive. */
export function validateCacheWriteDetails(
  value: unknown,
  aggregate: number,
): CacheWriteDetails | undefined {
  const v = record(value);
  if (
    !v ||
    Object.keys(v).length !== 2 ||
    !Number.isSafeInteger(aggregate) ||
    aggregate <= 0
  )
    return undefined;
  const details =
    "5m" in v ? pair(v["5m"], v["1h"], "5m") : pair(v["30m"], v["12h"], "30m");
  if (
    !details ||
    Object.values(details).reduce((sum, n) => sum + n, 0) !== aggregate
  )
    return undefined;
  return details;
}

const NAMESPACES = [
  "openai",
  "openaiCompatible",
  "anthropic",
  "gateway",
] as const;
const DETAIL_FIELDS = [
  "prompt_tokens_details",
  "input_tokens_details",
  "promptTokensDetails",
  "inputTokensDetails",
  "inputTokenDetails",
] as const;
const AGGREGATE_FIELDS = [
  "cache_creation_input_tokens",
  "cacheCreationInputTokens",
  "cache_write_input_tokens",
  "cacheWriteInputTokens",
  "cache_write_tokens",
  "cacheWriteTokens",
] as const;

function lifetimeCandidates(
  usage: { raw?: unknown } | undefined,
  providerMetadata: unknown,
): UsageRecord[] {
  const roots: UsageRecord[] = [];
  const embedded = record(usage)?.entryCacheWriteDetails;
  if (embedded !== undefined) roots.push({ entryCacheWriteDetails: embedded });
  const metadata = record(providerMetadata);
  for (const value of [
    usage?.raw,
    metadata,
    ...NAMESPACES.map((key) => metadata?.[key]),
  ]) {
    const r = record(value);
    if (!r) continue;
    roots.push(r);
    for (const nested of [
      r.usage,
      r.usageMetadata,
      record(r.response)?.usage,
      record(r.message)?.usage,
    ]) {
      const n = record(nested);
      if (n) roots.push(n);
    }
  }
  return roots.flatMap((root) => [
    root,
    ...DETAIL_FIELDS.flatMap((key) => {
      const details = record(root[key]);
      return details ? [details] : [];
    }),
  ]);
}

/** Distinguishes an omitted streaming detail from a malformed/conflicting
 * explicit report; omission may retain a previous matching receipt. */
export function hasCacheWriteLifetimeReport(raw: unknown): boolean {
  return lifetimeCandidates({ raw }, undefined).some((candidate) =>
    [
      "entryCacheWriteDetails",
      "cacheWriteDetails",
      "cache_write_tokens_details",
      "cache_creation",
    ].some((key) => key in candidate),
  );
}

/** Inspect only known provider usage envelopes. Any conflicting complete
 * breakdown, explicit aggregate or malformed lifetime report fails closed
 * to the existing flat cache-write rate; no inference from missing tokens. */
export function extractCacheWriteDetails(
  usage:
    | {
        raw?: unknown;
        inputTokens?: number;
        cachedInputTokens?: number;
        inputTokenDetails?: {
          cacheReadTokens?: number;
          cacheWriteTokens?: number;
        };
      }
    | undefined,
  providerMetadata: unknown,
  aggregate = usage?.inputTokenDetails?.cacheWriteTokens ?? 0,
): CacheWriteDetails | undefined {
  if (!Number.isSafeInteger(aggregate) || aggregate <= 0) return undefined;
  const total = count(usage?.inputTokens);
  const read =
    count(
      usage?.inputTokenDetails?.cacheReadTokens ?? usage?.cachedInputTokens,
    ) ?? 0;
  if (total !== undefined && read + aggregate > total) return undefined;

  const candidates = lifetimeCandidates(usage, providerMetadata);
  let selected: CacheWriteDetails | undefined;
  for (const candidate of candidates) {
    const explicit = AGGREGATE_FIELDS.map((key) => candidate[key]).filter(
      (v) => count(v) !== undefined,
    );
    if (explicit.some((v) => v !== aggregate)) return undefined;
    const reports: unknown[] = [];
    if ("entryCacheWriteDetails" in candidate)
      reports.push(candidate.entryCacheWriteDetails);
    if ("cacheWriteDetails" in candidate)
      reports.push(candidate.cacheWriteDetails);
    if ("cache_write_tokens_details" in candidate) {
      const native = record(candidate.cache_write_tokens_details);
      reports.push(pair(native?.ttl_30m_tokens, native?.ttl_12h_tokens, "30m"));
    }
    if ("cache_creation" in candidate) {
      const native = record(candidate.cache_creation);
      reports.push(
        pair(
          native?.ephemeral_5m_input_tokens,
          native?.ephemeral_1h_input_tokens,
          "5m",
        ),
      );
    }
    for (const report of reports) {
      const details = validateCacheWriteDetails(report, aggregate);
      if (
        !details ||
        (selected && JSON.stringify(selected) !== JSON.stringify(details))
      )
        return undefined;
      selected = details;
    }
  }
  return selected;
}
