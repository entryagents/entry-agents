import { expect, test } from "bun:test";
import { evaluateModelCreditPacing } from "./model-credit-pacing";
import { getPlanDefinition, PLAN_IDS } from "./plans";

const notices = [
  "You've hit your 5-hour usage limit. Wait for the window to reset, upgrade your plan, or add $5 Extra Credits to keep going immediately.",
  "You've hit your 7-day usage limit. Upgrade to Builder/Scale or add $5 Extra Credits to bypass weekly pacing.",
  "You've hit your cycle usage limit. Upgrade your plan or add Extra Credits to continue.",
];

test("paid pacing preserves exact ordered block notices and tightest remaining budget across plans", () => {
  let checked = 0;
  for (const plan of PLAN_IDS) {
    const windows = getPlanDefinition(plan).usageWindows;
    if (!windows) {
      expect(["free", "pro", "max"]).toContain(plan);
      continue;
    }
    for (const [five, weekly, monthly] of [-9, -1, 0, 1].flatMap((a) =>
      [-9, -1, 0, 1].flatMap((b) =>
        [-9, -1, 0, 1].map((c) => [a, b, c] as const),
      ),
    )) {
      for (const extra of [undefined, null, 0, 1, 999]) {
        for (const mode of ["rolling", "fixed"] as const) {
          const result = evaluateModelCreditPacing(
            {
              last5HoursCents: windows.fiveHourLimitCents + five,
              last7DaysCents: windows.weeklyLimitCents + weekly,
              last30DaysCents: windows.monthlyLimitCents + monthly,
              mode,
            },
            windows,
            extra,
          );
          const firstExhausted = [five, weekly, monthly].findIndex(
            (offset) => offset >= 0,
          );
          if (extra && extra > 0)
            expect(result).toEqual({ windowBudgetCents: null });
          else if (firstExhausted >= 0)
            expect(result).toEqual({
              blockedCode: "PLAN_WINDOW_LIMIT_REACHED",
              blockedNotice: notices[firstExhausted],
            });
          else
            expect(result).toEqual({
              windowBudgetCents: Math.min(-five, -weekly, -monthly),
            });
          checked++;
        }
      }
    }
  }
  expect(checked).toBe(5120);
});
