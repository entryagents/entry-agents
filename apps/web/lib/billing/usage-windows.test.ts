import { describe, expect, test } from "bun:test";

import {
  ACTIVE_PLAN_IDS,
  findExceededUsageWindow,
  getPlanDefinition,
  type PlanId,
  normalizePlanId,
  PLAN_CATALOG,
  type UsageWindowTotals,
} from "@/lib/billing/plans";

const ZERO_TOTALS: UsageWindowTotals = {
  last5HoursCents: 0,
  last7DaysCents: 0,
  last30DaysCents: 0,
};

describe("findExceededUsageWindow", () => {
  const windows = PLAN_CATALOG.builder_monthly.usageWindows!;

  test("returns null when all windows are under their limits", () => {
    expect(
      findExceededUsageWindow(
        {
          last5HoursCents: windows.fiveHourLimitCents - 1,
          last7DaysCents: windows.weeklyLimitCents - 1,
          last30DaysCents: windows.monthlyLimitCents - 1,
        },
        windows,
      ),
    ).toBeNull();
  });

  test("flags the 5-hour window at exactly its limit", () => {
    expect(
      findExceededUsageWindow(
        {
          ...ZERO_TOTALS,
          last5HoursCents: windows.fiveHourLimitCents,
        },
        windows,
      ),
    ).toBe("fiveHour");
  });

  test("5-hour wins over weekly/monthly when several are full (nearest reset first)", () => {
    expect(
      findExceededUsageWindow(
        {
          last5HoursCents: windows.fiveHourLimitCents,
          last7DaysCents: windows.weeklyLimitCents,
          last30DaysCents: windows.monthlyLimitCents,
        },
        windows,
      ),
    ).toBe("fiveHour");
  });

  test("flags weekly only when 5-hour is not full", () => {
    expect(
      findExceededUsageWindow(
        {
          ...ZERO_TOTALS,
          last5HoursCents: windows.fiveHourLimitCents - 1,
          last7DaysCents: windows.weeklyLimitCents,
        },
        windows,
      ),
    ).toBe("weekly");
  });

  test("flags monthly only when 5-hour and weekly are not full", () => {
    expect(
      findExceededUsageWindow(
        {
          ...ZERO_TOTALS,
          last7DaysCents: windows.weeklyLimitCents - 1,
          last30DaysCents: windows.monthlyLimitCents,
        },
        windows,
      ),
    ).toBe("monthly");
  });

  const activePaidPlanWindows = [
    ["sprint_weekly", 150, 60, 150, 150],
    ["sprint_monthly", 400, 100, 150, 400],
    ["builder_weekly", 350, 105, 350, 350],
    ["builder_monthly", 1000, 200, 250, 1000],
    ["scale_weekly", 800, 280, 800, 800],
    ["scale_monthly", 2500, 875, 2500, 2500],
  ] as const satisfies readonly (readonly [
    PlanId,
    number,
    number,
    number,
    number,
  ])[];

  test("all six active paid pass prices, grants and window caps match the current published catalog", () => {
    expect(ACTIVE_PLAN_IDS.filter((id) => id !== "free")).toEqual(
      activePaidPlanWindows.map(([id]) => id),
    );
    expect(PLAN_CATALOG.free.usageWindows).toBeUndefined();
    for (const [id, price, burst, weekly, cycle] of activePaidPlanWindows) {
      const plan = PLAN_CATALOG[id];
      expect(plan.priceUsdCents).toBe(price);
      expect(plan.creditGrantCents).toBe(price);
      expect(plan.usageWindows).toEqual({
        fiveHourLimitCents: burst,
        weeklyLimitCents: weekly,
        monthlyLimitCents: cycle,
      });
      expect(plan.cadence).toBe(id.endsWith("_weekly") ? "weekly" : "monthly");
    }
  });

  test("each active paid pass enforces exact rolling and fixed gating thresholds", () => {
    for (const [id, , burst, weekly, cycle] of activePaidPlanWindows) {
      const planWindows = PLAN_CATALOG[id].usageWindows!;
      for (const mode of ["rolling", "fixed"] as const) {
        const under = {
          last5HoursCents: burst - 1,
          last7DaysCents: weekly - 1,
          last30DaysCents: cycle - 1,
          mode,
        };
        expect(findExceededUsageWindow(under, planWindows)).toBeNull();
        expect(
          findExceededUsageWindow(
            { ...under, last5HoursCents: burst },
            planWindows,
          ),
        ).toBe("fiveHour");
        expect(
          findExceededUsageWindow(
            { ...under, last7DaysCents: weekly },
            planWindows,
          ),
        ).toBe("weekly");
        expect(
          findExceededUsageWindow(
            { ...under, last30DaysCents: cycle },
            planWindows,
          ),
        ).toBe("monthly");
        expect(
          findExceededUsageWindow(
            {
              last5HoursCents: burst,
              last7DaysCents: weekly,
              last30DaysCents: cycle,
              mode,
            },
            planWindows,
          ),
        ).toBe("fiveHour");
      }
    }
  });

  test("legacy Plus and Entry keep their stored IDs but resolve to current Sprint and Builder monthly terms", () => {
    expect(normalizePlanId("goat")).toBe("entry");
    expect(normalizePlanId("plus")).toBe("plus");
    expect(normalizePlanId("entry")).toBe("entry");
    for (const [legacyId, currentId] of [
      ["plus", "sprint_monthly"],
      ["entry", "builder_monthly"],
    ] as const) {
      const legacy = getPlanDefinition(legacyId);
      const current = getPlanDefinition(currentId);
      expect(legacy.id).toBe(legacyId);
      expect(legacy.name).toBe(current.name);
      expect(legacy.priceUsdCents).toBe(current.priceUsdCents);
      expect(legacy.creditGrantCents).toBe(current.creditGrantCents);
      expect(legacy.usageWindows).toEqual(current.usageWindows);
      expect(ACTIVE_PLAN_IDS).not.toContain(legacyId);
    }
    expect(getPlanDefinition("goat")).toEqual(getPlanDefinition("entry"));
  });
});
