import { expect, test } from "bun:test";
import {
  previewBulkModelCreditEdit,
  CREDIT_BULK_PLAN_TIERS,
} from "./model-credit-bulk";
import {
  getDefaultModelDealsConfig,
  preserveLegacyModelDealRules,
  resolveModelDealRule,
  resolveLegacyModelDealRule,
  type ModelDealEntry,
} from "./model-deals";

function entry(modelId: string, value: number): ModelDealEntry {
  return {
    modelId,
    label: modelId,
    category: "frontier",
    defaultRule: {
      enabled: true,
      stretchMultiplier: 1,
      creditValueMultiplier: value,
    },
    byPlan: {
      free: { enabled: false, stretchMultiplier: 1 },
      builder_monthly: {
        enabled: false,
        stretchMultiplier: 2,
        creditValueMultiplier: 0.75,
      },
    },
  };
}
const original = () => ({
  ...getDefaultModelDealsConfig(),
  deals: [
    entry("astra", 0.5),
    entry("gemini", 3),
    entry("disabled", 1),
    entry("unselected", 2),
  ],
});
const eligible = new Set(["astra", "gemini", "unselected"]);
const selected = new Set(["astra", "gemini", "disabled", "missing"]);

test("bulk paid draft counts only selected enabled models and retains all access/legacy settings", () => {
  const before = original();
  const result = previewBulkModelCreditEdit(
    before,
    selected,
    eligible,
    "paid",
    0.5,
  );
  expect(result.selectedCount).toBe(2);
  expect(result.changedModelCount).toBe(2);
  expect(result.changedRuleCount).toBe(7);
  expect(result.config.autoRoute).toBe(before.autoRoute);
  expect(result.config.updatedAt).toBe(before.updatedAt);
  expect(result.config.deals[2]).toBe(before.deals[2]);
  expect(result.config.deals[3]).toBe(before.deals[3]);
  for (const modelId of ["astra", "gemini"]) {
    expect(resolveModelDealRule(modelId, "free", result.config)).toEqual(
      resolveModelDealRule(modelId, "free", before),
    );
    for (const tier of CREDIT_BULK_PLAN_TIERS.filter(
      (tier) => tier !== "free",
    )) {
      const prior = resolveModelDealRule(modelId, tier, before);
      const next = resolveModelDealRule(modelId, tier, result.config);
      expect(next.stretchMultiplier).toBe(0.5);
      expect(next.enabled).toBe(prior.enabled);
      expect(
        resolveLegacyModelDealRule(modelId, tier, result.config)
          .stretchMultiplier,
      ).toBe(
        resolveLegacyModelDealRule(modelId, tier, before).stretchMultiplier,
      );
    }
  }
  const persisted = preserveLegacyModelDealRules(before, result.config);
  expect(
    resolveLegacyModelDealRule("astra", "builder_monthly", persisted)
      .stretchMultiplier,
  ).toBe(2);
  expect(
    resolveModelDealRule("astra", "builder_monthly", persisted)
      .stretchMultiplier,
  ).toBe(0.5);
  expect(before.deals[1]?.defaultRule.creditValueMultiplier).toBe(3);
});

test("default, specific plan, all paid, and Free-inclusive are distinct scopes", () => {
  const before = original();
  const only = new Set(["astra"]);
  const defaults = previewBulkModelCreditEdit(
    before,
    only,
    eligible,
    "default",
    2,
  ).config;
  expect(
    resolveModelDealRule("astra", "sprint_weekly", defaults).stretchMultiplier,
  ).toBe(2);
  expect(
    resolveModelDealRule("astra", "builder_monthly", defaults)
      .stretchMultiplier,
  ).toBe(0.75);
  expect(
    resolveModelDealRule("astra", "free", defaults).stretchMultiplier,
  ).toBe(1);
  const individual = previewBulkModelCreditEdit(
    before,
    only,
    eligible,
    "scale_monthly",
    4,
  ).config;
  expect(
    resolveModelDealRule("astra", "scale_monthly", individual)
      .stretchMultiplier,
  ).toBe(4);
  expect(
    resolveModelDealRule("astra", "scale_weekly", individual).stretchMultiplier,
  ).toBe(0.5);
  const all = previewBulkModelCreditEdit(before, only, eligible, "all", 3);
  expect(all.changedRuleCount).toBe(7);
  expect(
    resolveModelDealRule("astra", "free", all.config).stretchMultiplier,
  ).toBe(3);
  expect(all.config.deals[0]?.defaultRule).toBe(before.deals[0]?.defaultRule);
});

test("empty, disabled-only, invalid, partial or unchanged selection never mutates anything unintentionally", () => {
  const before = original();
  for (const [selection, value] of [
    [new Set<string>(), 0.5],
    [new Set(["disabled"]), 0.5],
    [selected, null],
    [selected, 0.001],
    [selected, Infinity],
    [selected, -1],
    [selected, 21],
  ] as const) {
    const result = previewBulkModelCreditEdit(
      before,
      selection,
      eligible,
      "paid",
      value,
    );
    expect(result.config).toBe(before);
    expect(result.changedRuleCount).toBe(0);
  }
  const unchanged = previewBulkModelCreditEdit(
    before,
    new Set(["astra"]),
    eligible,
    "sprint_weekly",
    0.5,
  );
  expect(unchanged.config).toBe(before);
  expect(unchanged.selectedCount).toBe(1);
  const sponsored = previewBulkModelCreditEdit(
    before,
    new Set(["astra"]),
    eligible,
    "sprint_weekly",
    0,
  );
  expect(
    resolveModelDealRule("astra", "sprint_weekly", sponsored.config)
      .stretchMultiplier,
  ).toBe(0);
  expect(
    resolveModelDealRule("gemini", "sprint_weekly", sponsored.config)
      .stretchMultiplier,
  ).toBe(3);
});
