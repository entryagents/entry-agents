import { describe, expect, test } from "bun:test";
import {
  computeRealtimeSpendCap,
  buildSubagentBudgetGuard,
  applySpendToBudgets,
} from "@/lib/chat/realtime-spend-cap";
import {
  billedUsageMicros,
  computeBilledCostUsd,
  getActiveDealsSummaryForPlan,
  getDefaultModelDealsConfig,
  getQuotedModelCreditMultiplier,
  isValidCreditValueMultiplier,
  parseQuotedModelCreditMultiplier,
  preserveLegacyModelDealRules,
  providerBudgetForCredit,
  remainingProviderTurnCents,
  resolveLegacyModelDealRule,
  resolveModelDealRule,
  serializeModelCreditTariff,
  type ModelDealEntry,
} from "./model-deals";

function entry(
  modelId: string,
  stretchMultiplier = 1,
  creditValueMultiplier?: number,
): ModelDealEntry {
  return {
    modelId,
    label: modelId,
    category: "frontier",
    byPlan: {},
    defaultRule: { enabled: true, stretchMultiplier, creditValueMultiplier },
  };
}
function config(...deals: ModelDealEntry[]) {
  return { ...getDefaultModelDealsConfig(), deals };
}

describe("per-model credit pricing", () => {
  test("a 0.5x credit value doubles charge and halves each pass's face value, not a flat $5 cap", () => {
    for (const face of [4, 10, 25]) {
      expect(computeBilledCostUsd(face * 0.5, 0.5)).toBe(face);
    }
    expect(billedUsageMicros(0.0025, 0.5)).toBe(5000);
    expect(billedUsageMicros(0.0025, 2.5)).toBe(1000);
    expect(billedUsageMicros(100, 0)).toBe(0);
    for (const value of [NaN, Infinity, -1, 0.000001, 20.01, "0.5", ""]) {
      expect(isValidCreditValueMultiplier(value)).toBe(false);
    }
    for (const value of [0, 0.05, 0.5, 1, 2.5, 20]) {
      expect(isValidCreditValueMultiplier(value)).toBe(true);
    }
  });
  test("modern edits, removals and plan changes do not reprice a pinned old call", () => {
    const old = config(
      entry("astra"),
      entry("flash", 3),
      entry("astra:free", 0),
    );
    const before = serializeModelCreditTariff("builder_monthly", old);
    const modern = preserveLegacyModelDealRules(
      old,
      config(entry("astra", 1, 0.5), entry("flash", 3)),
    );
    expect(
      resolveLegacyModelDealRule("astra", "builder_monthly", modern)
        .stretchMultiplier,
    ).toBe(1);
    expect(
      resolveModelDealRule("astra", "builder_monthly", modern)
        .stretchMultiplier,
    ).toBe(0.5);
    expect(
      resolveModelDealRule("flash", "builder_monthly", modern)
        .stretchMultiplier,
    ).toBe(3);
    expect(getQuotedModelCreditMultiplier(before, "astra")).toBe("1");
    const paid = serializeModelCreditTariff("builder_monthly", modern);
    const after = preserveLegacyModelDealRules(
      modern,
      config(entry("astra", 1, 0.25)),
    );
    expect(getQuotedModelCreditMultiplier(paid, "astra")).toBe("0.5");
    expect(
      getQuotedModelCreditMultiplier(
        serializeModelCreditTariff("scale_monthly", after),
        "astra",
      ),
    ).toBe("0.25");
    expect(
      resolveLegacyModelDealRule("flash", "builder_monthly", after)
        .stretchMultiplier,
    ).toBe(3);
    expect(
      resolveModelDealRule("flash", "builder_monthly", after).stretchMultiplier,
    ).toBe(1);
    expect(
      resolveModelDealRule("other-astra", "builder_monthly", after)
        .stretchMultiplier,
    ).toBe(1);
    expect(
      resolveModelDealRule("astra:free", "free", after).stretchMultiplier,
    ).toBe(0);
  });
  test("free override, normalized exact ID, qualified alias and hidden premium rule disclosure", () => {
    const astra = entry("astra", 1, 0.5);
    astra.byPlan.free = { enabled: true, stretchMultiplier: 1 };
    astra.defaultRule.enabled = false;
    const cfg = config(astra, entry("openai/astra", 1, 0.25));
    expect(resolveModelDealRule(" ASTRA ", "free", cfg).stretchMultiplier).toBe(
      1,
    );
    expect(
      resolveModelDealRule("OpenAI/Astra", "builder_monthly", cfg)
        .stretchMultiplier,
    ).toBe(0.25);
    expect(
      resolveModelDealRule("relay/astra", "builder_monthly", cfg)
        .stretchMultiplier,
    ).toBe(0.5);
    expect(
      getQuotedModelCreditMultiplier(
        serializeModelCreditTariff("builder_monthly", cfg),
        "openai/astra",
      ),
    ).toBe("0.25");
    expect(
      getActiveDealsSummaryForPlan("builder_monthly", cfg).map(
        (deal) => deal.stretchMultiplier,
      ),
    ).toEqual([0.5, 0.25]);
    expect(() => parseQuotedModelCreditMultiplier("0.5x")).toThrow();
    expect(() => parseQuotedModelCreditMultiplier("")).toThrow();
  });
  test("premium preflight reserves raw equivalent before max output is computed", () => {
    const preflight = (multiplier: number) =>
      computeRealtimeSpendCap({
        estimatedInputTokens: 0,
        lastStepUsage: undefined,
        cost: { input: 8, output: 40 },
        remainingWindowBudgetCents: providerBudgetForCredit(10, multiplier),
        remainingBalanceCents: 100,
        enforceCreditBlock: true,
      });
    expect(preflight(1).maxOutputTokens).toBe(2450);
    expect(preflight(0.5).maxOutputTokens).toBe(1225);
    expect(providerBudgetForCredit(10, 0)).toBeNull();
  });
  test("explicit automation credit cap and independent raw safety cap bind in the right units", () => {
    const state = {
      rawCostUsd: 3,
      rawCapCents: 5000,
      billedCostMicros: 6_000_000,
      billedCapCents: 1000,
      multiplier: 0.5,
    };
    expect(remainingProviderTurnCents(state)).toBe(200);
    expect(remainingProviderTurnCents({ ...state, rawCostUsd: 49 })).toBe(100);
    expect(
      remainingProviderTurnCents({
        ...state,
        billedCostMicros: 10_000_000,
        multiplier: 0,
      }),
    ).toBe(0);
    expect(remainingProviderTurnCents({ ...state, multiplier: 0 })).toBe(4700);
  });
  test("mixed subagents share adjusted credit budget and exact raw ledger quote", () => {
    let window = 10;
    let balance = 100;
    const reports: number[] = [];
    const multiplier = (id: string) => (id === "astra" ? 0.5 : 2);
    const guard = buildSubagentBudgetGuard({
      getWindowRemainingCents: () => window,
      getBalanceRemainingCents: () => balance,
      getEnforceCreditBlock: () => true,
      getCreditMultiplier: multiplier,
      getCost: () => ({ input: 8, output: 40 }),
      spendCents: (_costCents, raw, id) => {
        reports.push(billedUsageMicros(raw!, multiplier(id!)));
        const result = applySpendToBudgets({
          remainingWindowBudgetCents: window,
          remainingBalanceCents: balance,
          enforceCreditBlock: true,
          costCents: reports.at(-1)! / 10_000,
        });
        window = result.remainingWindowBudgetCents!;
        balance = result.remainingBalanceCents;
        return result;
      },
    });
    expect(guard.planSubagent("astra").maxOutputTokens).toBe(1225);
    const result = guard.noteSubagentStepUsage("astra", {
      inputTokens: 0,
      outputTokens: 1000,
      totalTokens: 1000,
      inputTokenDetails: {
        noCacheTokens: undefined,
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
      },
      outputTokenDetails: {
        textTokens: undefined,
        reasoningTokens: undefined,
      },
    });
    expect(result.stop).toBe(false);
    expect(window).toBe(2);
    expect(guard.planSubagent("astra").maxOutputTokens).toBe(245);
    expect(guard.planSubagent("flash").maxOutputTokens).toBe(980);
    expect(reports).toEqual([80000]);
  });
});
