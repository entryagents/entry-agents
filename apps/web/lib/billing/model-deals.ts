export type DealPlanTier =
  | "free"
  | "sprint_weekly"
  | "sprint_monthly"
  | "builder_weekly"
  | "builder_monthly"
  | "scale_weekly"
  | "scale_monthly";

export interface ModelDealRule {
  enabled: boolean;
  /**
   * Billed cost divisor:
   * - `0` => free (`billed_cost_cents = 0`)
   * - `1.0` => pass-through (`billed_cost_cents = gateway_cost_cents`)
   * - `0.5` => half credit value (2x charge)
   * - `2.5` => 2.5x stretch (`billed_cost_cents = gateway_cost_cents / 2.5`)
   */
  stretchMultiplier: number;
  /** Modern immutable-turn tariff. Keep the legacy divisor unchanged when
   * editing it so an older deployment settling an already-admitted turn
   * cannot reprice that usage. */
  creditValueMultiplier?: number;
  badge?: string;
}

export interface ModelDealEntry {
  modelId: string;
  label: string;
  category: "free" | "flash" | "mid" | "frontier";
  /** Per-plan overrides; falls back to `defaultRule` if omitted. */
  byPlan: Partial<Record<DealPlanTier, ModelDealRule>>;
  defaultRule: ModelDealRule;
}

export interface AutoRoutePeakConfig {
  /** Whether DeepSeek peak UTC routing is active (00:00–15:59 UTC). */
  respectDeepSeekPeakUtc: boolean;
  peakStartUtcHour: number;
  peakEndUtcHour: number;
  offPeakFlashModelId: string;
  peakFlashModelId: string;
  plannerModelId: string;
}

export interface ModelDealsConfig {
  updatedAt: string;
  autoRoute: AutoRoutePeakConfig;
  deals: ModelDealEntry[];
}

export const MODEL_DEALS_SETTINGS_ID = "model_deals_config";

export const DEFAULT_AUTO_ROUTE_CONFIG: AutoRoutePeakConfig = {
  respectDeepSeekPeakUtc: false,
  peakStartUtcHour: 0,
  peakEndUtcHour: 16,
  offPeakFlashModelId: "",
  peakFlashModelId: "",
  plannerModelId: "",
};

/**
 * No hardcoded models or deals — all models are fetched live from the gateway
 * and configured in real time from `/settings/admin/deals`.
 */
export const DEFAULT_MODEL_DEALS: ModelDealEntry[] = [];

export function getDefaultModelDealsConfig(): ModelDealsConfig {
  return {
    updatedAt: new Date(0).toISOString(),
    autoRoute: { ...DEFAULT_AUTO_ROUTE_CONFIG },
    deals: [],
  };
}

/** Maps legacy or canonical plan IDs to their DealPlanTier. */
export function normalizeDealPlanTier(
  planId: string | null | undefined,
): DealPlanTier {
  switch (planId) {
    case "sprint_weekly":
      return "sprint_weekly";
    case "sprint_monthly":
    case "plus":
      return "sprint_monthly";
    case "builder_weekly":
      return "builder_weekly";
    case "builder_monthly":
    case "entry":
    case "goat":
    case "pro":
      return "builder_monthly";
    case "scale_weekly":
      return "scale_weekly";
    case "scale_monthly":
    case "max":
      return "scale_monthly";
    default:
      return "free";
  }
}

export const MIN_POSITIVE_CREDIT_VALUE_MULTIPLIER = 0.05;
export const MAX_CREDIT_VALUE_MULTIPLIER = 20;

export function isValidCreditValueMultiplier(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    (value === 0 ||
      (value >= MIN_POSITIVE_CREDIT_VALUE_MULTIPLIER &&
        value <= MAX_CREDIT_VALUE_MULTIPLIER))
  );
}

export function effectiveModelCreditMultiplier(rule: ModelDealRule): number {
  return rule.creditValueMultiplier ?? rule.stretchMultiplier;
}

export function formatCreditValueMultiplier(value: number): string {
  if (value === 0) return "Free ($0)";
  const short = (number: number) => String(Number(number.toFixed(4)));
  return value < 1
    ? `${short(value)}× value · ${short(1 / value)}× charge`
    : value === 1
      ? "1× base rate"
      : `${short(value)}× value`;
}

function defaultRuleForModel(modelId: string): ModelDealRule {
  return {
    enabled: true,
    stretchMultiplier: modelId.endsWith(":free") ? 0 : 1,
  };
}

/** Select the exact configured model first. Only use a qualified alias of a
 * configured unqualified ID as a fallback, never a provider-wide policy. */
function findModelDeal(modelId: string, config: ModelDealsConfig) {
  const normalizedId = modelId.trim().toLowerCase();
  return (
    config.deals.find((d) => d.modelId.trim().toLowerCase() === normalizedId) ??
    (!normalizedId.endsWith(":free")
      ? config.deals.find((d) =>
          normalizedId.endsWith(`/${d.modelId.trim().toLowerCase()}`),
        )
      : undefined)
  );
}

export function resolveModelDealRule(
  modelId: string,
  planId: string | null | undefined,
  config: ModelDealsConfig = getDefaultModelDealsConfig(),
): ModelDealRule {
  const normalizedId = modelId.trim().toLowerCase();
  const match = findModelDeal(normalizedId, config);
  const tier = normalizeDealPlanTier(planId);
  const rule = match
    ? (match.byPlan[tier] ?? match.defaultRule)
    : defaultRuleForModel(normalizedId);
  return { ...rule, stretchMultiplier: effectiveModelCreditMultiplier(rule) };
}

/** During rolling deployments only modern calls use the new tariff. Legacy
 * retries with no saved quote continue to use the pre-change divisor. */
export function resolveLegacyModelDealRule(
  modelId: string,
  planId: string | null | undefined,
  config: ModelDealsConfig,
): ModelDealRule {
  const normalizedId = modelId.trim().toLowerCase();
  const tier = normalizeDealPlanTier(planId);
  const match = config.deals.find((d) =>
    normalizedId.endsWith(":free")
      ? d.modelId.trim().toLowerCase() === normalizedId
      : d.modelId.trim().toLowerCase() === normalizedId ||
        normalizedId.endsWith(`/${d.modelId.trim().toLowerCase()}`),
  );
  return match
    ? (match.byPlan[tier] ?? match.defaultRule)
    : defaultRuleForModel(normalizedId);
}

/** Write a modern revision while preserving every old deployment's rule.
 * A removed row or reset gets modern default values but retains the legacy
 * entries until those admitted runs are safely retired. */
export function preserveLegacyModelDealRules(
  previous: ModelDealsConfig,
  requested: ModelDealsConfig,
): ModelDealsConfig {
  const previousById = new Map(
    previous.deals.map((d) => [d.modelId.trim().toLowerCase(), d]),
  );
  const requestedById = new Map(
    requested.deals.map((d) => [d.modelId.trim().toLowerCase(), d]),
  );
  const ids = new Set([...previousById.keys(), ...requestedById.keys()]);
  const deals: ModelDealEntry[] = [];
  for (const id of ids) {
    const old = previousById.get(id);
    const next = requestedById.get(id);
    const fallback = defaultRuleForModel(id.toLowerCase());
    const oldDefault = old?.defaultRule ?? fallback;
    const nextDefault = next?.defaultRule ?? fallback;
    const preserve = (oldRule: ModelDealRule, requestedRule: ModelDealRule) => {
      const effective = effectiveModelCreditMultiplier(requestedRule);
      const { creditValueMultiplier: _, ...rest } = requestedRule;
      return {
        ...rest,
        stretchMultiplier: oldRule.stretchMultiplier,
        ...(effective === oldRule.stretchMultiplier
          ? {}
          : { creditValueMultiplier: effective }),
      };
    };
    if (!next && !old) continue;
    const entry = next ?? old!;
    const byPlan: ModelDealEntry["byPlan"] = {};
    for (const tier of new Set([
      ...Object.keys(old?.byPlan ?? {}),
      ...Object.keys(next?.byPlan ?? {}),
    ]) as Set<DealPlanTier>) {
      byPlan[tier] = preserve(
        old?.byPlan[tier] ?? oldDefault,
        next?.byPlan[tier] ?? nextDefault,
      );
    }
    deals.push({
      ...entry,
      defaultRule: preserve(oldDefault, nextDefault),
      byPlan,
    });
  }
  return { ...requested, deals };
}

/** The Workflow SDK can corrupt numbers when serializing step arguments
 * alongside large context. Keep the server-owned tariff as one JSON string
 * for the entire admitted turn, including continuations and retries. */
export function serializeModelCreditTariff(
  planId: string | null | undefined,
  config: ModelDealsConfig,
  legacy = false,
): string {
  const tier = normalizeDealPlanTier(planId);
  return JSON.stringify({
    tier,
    legacy,
    deals: config.deals.map((entry) => {
      const rule = entry.byPlan[tier] ?? entry.defaultRule;
      const multiplier = legacy
        ? rule.stretchMultiplier
        : effectiveModelCreditMultiplier(rule);
      return { modelId: entry.modelId, multiplier: String(multiplier) };
    }),
  });
}

export function isLegacyModelCreditTariff(tariff: string): boolean {
  return (JSON.parse(tariff) as { legacy?: boolean }).legacy === true;
}

export function getQuotedModelCreditMultiplier(
  tariff: string,
  modelId: string,
): string {
  const parsed = JSON.parse(tariff) as {
    legacy: boolean;
    deals: { modelId: string; multiplier: string }[];
  };
  const normalizedId = modelId.trim().toLowerCase();
  const exact = parsed.deals.find(
    (d) => d.modelId.trim().toLowerCase() === normalizedId,
  );
  const alias = (d: { modelId: string }) =>
    !normalizedId.endsWith(":free") &&
    normalizedId.endsWith(`/${d.modelId.trim().toLowerCase()}`);
  const match = parsed.legacy
    ? parsed.deals.find(
        (d) => d.modelId.trim().toLowerCase() === normalizedId || alias(d),
      )
    : (exact ?? parsed.deals.find(alias));
  const quote =
    match?.multiplier ?? (normalizedId.endsWith(":free") ? "0" : "1");
  parseQuotedModelCreditMultiplier(quote);
  return quote;
}

export function parseQuotedModelCreditMultiplier(quote: string): number {
  const value = Number(quote);
  // Accept preexisting finite positive legacy divisors, even those smaller
  // than the bounds enforced for new modern admin edits.
  if (
    !quote ||
    String(value) !== quote ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > MAX_CREDIT_VALUE_MULTIPLIER
  ) {
    throw new Error("Invalid model credit tariff");
  }
  return value;
}

/**
 * Pure billing formula:
 * `billed_cost_cents = stretch_multiplier === 0 ? 0 : gateway_cost_cents / stretch_multiplier`
 * Preserves raw `gateway_cost_cents` as the official token cost source of truth.
 */
export function computeBilledCostUsd(
  gatewayCostUsd: number,
  stretchMultiplier: number,
): number {
  if (gatewayCostUsd <= 0 || stretchMultiplier === 0) {
    return 0;
  }
  const safeMultiplier =
    Number.isFinite(stretchMultiplier) && stretchMultiplier > 0
      ? stretchMultiplier
      : 1;
  return gatewayCostUsd / safeMultiplier;
}

export function computeBilledCostCents(
  gatewayCostCents: number,
  stretchMultiplier: number,
): number {
  return computeBilledCostUsd(gatewayCostCents, stretchMultiplier);
}

export function getActiveDealsSummaryForPlan(
  planId: string | null | undefined,
  config: ModelDealsConfig = getDefaultModelDealsConfig(),
): Array<{
  modelId: string;
  label: string;
  category: ModelDealEntry["category"];
  stretchMultiplier: number;
  badge: string;
}> {
  const tier = normalizeDealPlanTier(planId);
  return config.deals
    .map((entry) => {
      const rule = entry.byPlan[tier] ?? entry.defaultRule;
      const multiplier = effectiveModelCreditMultiplier(rule);
      return {
        modelId: entry.modelId,
        label: entry.label,
        category: entry.category,
        enabled: rule.enabled,
        stretchMultiplier: multiplier,
        badge:
          multiplier < 1
            ? formatCreditValueMultiplier(multiplier)
            : (rule.badge ?? formatCreditValueMultiplier(multiplier)),
      };
    })
    .filter(
      (item) =>
        // The ledger applies the divisor even if the separate deal visibility
        // flag is off. Never hide a rate that charges credits faster.
        (item.stretchMultiplier > 0 && item.stretchMultiplier < 1) ||
        (item.enabled &&
          (item.stretchMultiplier === 0 || item.stretchMultiplier > 1)),
    );
}

/** A credit budget in USD cents expressed in base provider-price cents.
 * Zero is sponsored, hence there is no *credit* constraint; the independent
 * raw provider-turn safety cap still applies. */
export function providerBudgetForCredit(
  creditCents: number | null,
  multiplier: number,
): number | null {
  return creditCents === null || multiplier === 0
    ? null
    : creditCents * multiplier;
}

export function billedUsageMicros(rawUsd: number, multiplier: number): number {
  const effective = computeBilledCostUsd(rawUsd, multiplier);
  return effective > 0 ? Math.max(1, Math.round(effective * 1_000_000)) : 0;
}

export function remainingProviderTurnCents(input: {
  rawCostUsd: number;
  rawCapCents: number;
  billedCostMicros: number;
  billedCapCents: number | null;
  multiplier: number;
}): number {
  const rawRemaining = input.rawCapCents - input.rawCostUsd * 100;
  if (Math.round(input.rawCostUsd * 100) >= input.rawCapCents)
    return Math.min(0, rawRemaining);
  const billedRemaining =
    input.billedCapCents === null
      ? null
      : input.billedCapCents - input.billedCostMicros / 10_000;
  const billedAsRaw = providerBudgetForCredit(
    billedRemaining,
    input.multiplier,
  );
  // Once explicit paid spend is exhausted no further call is admitted,
  // even if its currently selected model is sponsored.
  if (
    input.billedCapCents !== null &&
    Math.round(input.billedCostMicros / 10_000) >= input.billedCapCents
  )
    return Math.min(0, rawRemaining);
  return billedAsRaw === null
    ? rawRemaining
    : Math.min(rawRemaining, billedAsRaw);
}
