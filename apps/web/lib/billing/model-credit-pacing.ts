import {
  findExceededUsageWindow,
  type PlanUsageWindows,
  type UsageWindowTotals,
} from "./plans";

/**
 * Existing model-credit pacing decision, extracted from Workflow setup.
 *
 * The caller owns plan/expiry/admin eligibility, real balance, window mode
 * and credit-lot reads. This only evaluates already-applicable paid windows;
 * it is neither a dispatch reservation nor independent authorization.
 */
export function evaluateModelCreditPacing(
  totals: UsageWindowTotals,
  windows: PlanUsageWindows,
  purchasedCreditCents: number | null | undefined,
):
  | { blockedCode: "PLAN_WINDOW_LIMIT_REACHED"; blockedNotice: string }
  | { windowBudgetCents: number | null } {
  const hasExtraCredits = (purchasedCreditCents ?? 0) > 0;
  const exceeded = findExceededUsageWindow(totals, windows);
  if (exceeded && !hasExtraCredits) {
    return {
      blockedCode: "PLAN_WINDOW_LIMIT_REACHED",
      blockedNotice:
        exceeded === "fiveHour"
          ? "You've hit your 5-hour usage limit. Wait for the window to reset, upgrade your plan, or add $5 Extra Credits to keep going immediately."
          : exceeded === "weekly"
            ? "You've hit your 7-day usage limit. Upgrade to Builder/Scale or add $5 Extra Credits to bypass weekly pacing."
            : "You've hit your cycle usage limit. Upgrade your plan or add Extra Credits to continue.",
    };
  }

  return {
    // Preserve the tightest remaining allowance and purchased-credit bypass.
    windowBudgetCents: hasExtraCredits
      ? null
      : Math.min(
          windows.fiveHourLimitCents - totals.last5HoursCents,
          windows.weeklyLimitCents - totals.last7DaysCents,
          windows.monthlyLimitCents - totals.last30DaysCents,
        ),
  };
}
