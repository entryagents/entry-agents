import {
  effectiveModelCreditMultiplier,
  formatCreditValueMultiplier,
  isValidCreditValueMultiplier,
  type DealPlanTier,
  type ModelDealRule,
  type ModelDealsConfig,
} from "./model-deals";

export const CREDIT_BULK_PLAN_TIERS = [
  "free",
  "sprint_weekly",
  "sprint_monthly",
  "builder_weekly",
  "builder_monthly",
  "scale_weekly",
  "scale_monthly",
] as const satisfies readonly DealPlanTier[];

export type BulkCreditScope = DealPlanTier | "paid" | "all" | "default";

function updateRule(rule: ModelDealRule, value: number): ModelDealRule {
  if (effectiveModelCreditMultiplier(rule) === value) return rule;
  return {
    ...rule,
    creditValueMultiplier: value,
    badge: formatCreditValueMultiplier(value),
  };
}

/** Pure draft operation. Never edits access, presentation flags, legacy rates
 * or unselected/disabled models. The existing admin save path is the only
 * persistence authority; it validates and compare-and-swaps the whole draft. */
export function previewBulkModelCreditEdit(
  config: ModelDealsConfig,
  selectedIds: ReadonlySet<string>,
  enabledIds: ReadonlySet<string>,
  scope: BulkCreditScope,
  value: number | null,
): {
  config: ModelDealsConfig;
  selectedCount: number;
  changedModelCount: number;
  changedRuleCount: number;
} {
  const selectedCount = config.deals.filter(
    (deal) => selectedIds.has(deal.modelId) && enabledIds.has(deal.modelId),
  ).length;
  let changedModelCount = 0;
  let changedRuleCount = 0;
  if (!selectedCount || !isValidCreditValueMultiplier(value)) {
    return { config, selectedCount, changedModelCount, changedRuleCount };
  }

  const tiers =
    scope === "default"
      ? []
      : scope === "paid"
        ? CREDIT_BULK_PLAN_TIERS.filter((tier) => tier !== "free")
        : scope === "all"
          ? CREDIT_BULK_PLAN_TIERS
          : CREDIT_BULK_PLAN_TIERS.filter((tier) => tier === scope);
  const deals = config.deals.map((deal) => {
    if (!selectedIds.has(deal.modelId) || !enabledIds.has(deal.modelId))
      return deal;

    let changes = 0;
    const defaultRule =
      scope === "default"
        ? updateRule(deal.defaultRule, value)
        : deal.defaultRule;
    if (defaultRule !== deal.defaultRule) changes++;
    const byPlan = { ...deal.byPlan };
    for (const tier of tiers) {
      const current = deal.byPlan[tier] ?? deal.defaultRule;
      const next = updateRule(current, value);
      if (next !== current) {
        byPlan[tier] = next;
        changes++;
      }
    }
    if (!changes) return deal;
    changedModelCount++;
    changedRuleCount += changes;
    return { ...deal, defaultRule, byPlan };
  });
  return {
    config: changedModelCount ? { ...config, deals } : config,
    selectedCount,
    changedModelCount,
    changedRuleCount,
  };
}
