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
   * - `2.5` => 2.5x stretch (`billed_cost_cents = gateway_cost_cents / 2.5`)
   */
  stretchMultiplier: number;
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

export function resolveModelDealRule(
  modelId: string,
  planId: string | null | undefined,
  config: ModelDealsConfig = getDefaultModelDealsConfig(),
): ModelDealRule {
  const normalizedId = modelId.trim().toLowerCase();
  if (normalizedId.endsWith(":free")) {
    const match = config.deals.find(
      (d) => d.modelId.toLowerCase() === normalizedId,
    );
    const tier = normalizeDealPlanTier(planId);
    if (match) {
      return match.byPlan[tier] ?? match.defaultRule;
    }
    return { enabled: true, stretchMultiplier: 0, badge: "Free ($0)" };
  }

  const tier = normalizeDealPlanTier(planId);
  const match = config.deals.find(
    (d) =>
      d.modelId.toLowerCase() === normalizedId ||
      normalizedId.endsWith(`/${d.modelId.toLowerCase()}`),
  );
  if (!match) {
    return { enabled: true, stretchMultiplier: 1 };
  }
  return match.byPlan[tier] ?? match.defaultRule;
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
      return {
        modelId: entry.modelId,
        label: entry.label,
        category: entry.category,
        enabled: rule.enabled,
        stretchMultiplier: rule.stretchMultiplier,
        badge:
          rule.badge ??
          (rule.stretchMultiplier === 0
            ? "Free ($0)"
            : `${rule.stretchMultiplier}x`),
      };
    })
    .filter(
      (item) =>
        item.enabled &&
        (item.stretchMultiplier === 0 || item.stretchMultiplier > 1),
    );
}
