import {
  addOneCalendarMonth,
  computeRollingResetTimestamp,
  type PlanDefinition,
  type UsageWindowTotals,
} from "./plans";

type UsageDebit = { createdAt: Date | number; amountCents: number };

export function rollingPlanResetTimestamp(
  plan: PlanDefinition,
  window: "fiveHour" | "weekly",
  txs: UsageDebit[],
  totalSpendCents: number,
): string | null {
  if (!plan.usageWindows) return null;
  const limit =
    window === "fiveHour"
      ? plan.usageWindows.fiveHourLimitCents
      : plan.usageWindows.weeklyLimitCents;
  const hours = window === "fiveHour" ? 5 : 7 * 24;
  return computeRollingResetTimestamp(
    txs,
    totalSpendCents,
    limit,
    hours * 60 * 60 * 1000,
  );
}

/** Only display a sub-window refill if it occurs before the active pass ends.
 * No credit or cutoff calculations are changed by these display timestamps.
 */
export function passResetReporting(
  plan: PlanDefinition,
  billingCycleAnchor: Date | null,
  resets: Pick<UsageWindowTotals, "resetsAt5h" | "resetsAt7d">,
  nowMs: number,
): Pick<UsageWindowTotals, "resetsAt5h" | "resetsAt7d" | "resetsAt30d"> {
  if (!plan.usageWindows) {
    return { resetsAt5h: null, resetsAt7d: null, resetsAt30d: null };
  }
  const anchorMs = billingCycleAnchor?.getTime();
  const expiryMs =
    anchorMs !== undefined && Number.isFinite(anchorMs)
      ? plan.cadence === "weekly"
        ? anchorMs + 7 * 24 * 60 * 60 * 1000
        : addOneCalendarMonth(anchorMs).getTime()
      : null;
  const beforeExpiry = (reset: string | null | undefined): string | null => {
    if (!reset) return null;
    const resetMs = Date.parse(reset);
    if (!Number.isFinite(resetMs) || resetMs <= nowMs) return null;
    return expiryMs !== null && resetMs >= expiryMs ? null : reset;
  };
  return {
    resetsAt5h: beforeExpiry(resets.resetsAt5h),
    resetsAt7d: beforeExpiry(resets.resetsAt7d),
    // Legacy name: this is the pass end, not an auto-renewal promise.
    resetsAt30d:
      expiryMs !== null && expiryMs > nowMs
        ? new Date(expiryMs).toISOString()
        : null,
  };
}
