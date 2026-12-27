/**
 * The four paid subscription plans + Free tier Entry offers, backed by Bachs
 * for checkout/renewal (see lib/billing/bachs.ts) and a per-user credit
 * ledger (see lib/billing/credit-ledger.ts) for enforcement.
 *
 * Design:
 * - Free: $0, one-time $1 trial credit, restricted exclusively to models
 *   unlocked by the Admin in Platform Settings (getFreeTierModelId). When
 *   the trial credit hits zero, the user is hard-blocked (composer blurred,
 *   "Free tier ended, upgrade your account to use Entry") -- see
 *   resolveChatModelRuntime in app/workflows/chat.ts.
 * - Entry ($13/mo, id "entry"): grants $50 of credit per renewal with 5h /
 *   weekly / monthly usage windows in either sliding ("rolling") or fixed
 *   boundary ("fixed") mode, locked for the 1-month billing cycle.
 * - Plus/Entry/Pro/Max: paid, full access to every model in the live
 *   catalog. Each subscription cycle lasts 1 calendar month from the Bachs
 *   charge anchor (matching Bachs billing_cycle: { interval: "month", frequency: 1 }).
 */

export type PlanCadence = "free" | "weekly" | "monthly";
export type PlanTierGroup = "free" | "sprint" | "builder" | "scale";

export type PlanId =
  | "free"
  | "sprint_weekly"
  | "sprint_monthly"
  | "builder_weekly"
  | "builder_monthly"
  | "scale_weekly"
  | "scale_monthly"
  | "plus"
  | "entry"
  | "pro"
  | "max";

/**
 * Usage windows -- exclusive to the "Entry" plan (id "entry").
 * A plan with usageWindows can spend at most fiveHourLimitCents in a 5-hour
 * window, weeklyLimitCents in a 7-day window, and monthlyLimitCents in a
 * 1-month cycle -- enforced at the pre-turn billing gate in
 * resolveChatModelRuntime by summing usage_debit rows from credit_transactions.
 */
export interface PlanUsageWindows {
  /** Max spend in a 5-hour window, USD cents. */
  fiveHourLimitCents: number;
  /** Max spend in a 7-day window, USD cents. */
  weeklyLimitCents: number;
  /** Max spend in a 1-month window, USD cents. */
  monthlyLimitCents: number;
}

export type ExceededUsageWindow = "fiveHour" | "weekly" | "monthly" | null;

/**
 * Entry ($13/mo) window mode:
 * - "rolling": sliding trailing 5h / 7d / 1-month windows
 * - "fixed": fixed 5h / 7d / 1-month boundaries anchored to billingCycleAnchor
 */
export type EntryWindowMode = "rolling" | "fixed";

export type GoatWindowMode = EntryWindowMode;

export function normalizeEntryWindowMode(
  value: string | null | undefined,
): EntryWindowMode {
  return value === "fixed" ? "fixed" : "rolling";
}

export const normalizeGoatWindowMode = normalizeEntryWindowMode;

/**
 * Adds exactly 1 calendar month in UTC to the given anchor date, matching
 * Bachs' `billing_cycle: { interval: "month", frequency: 1 }` calculation.
 * End-of-month dates clamp to the last day of the target month (e.g.,
 * Jan 31 -> Feb 28/29) while preserving the exact UTC time-of-day.
 */
export function addOneCalendarMonth(anchor: Date | string | number): Date {
  const start = new Date(anchor);
  const year = start.getUTCFullYear();
  const month = start.getUTCMonth();
  const day = start.getUTCDate();
  const hours = start.getUTCHours();
  const minutes = start.getUTCMinutes();
  const seconds = start.getUTCSeconds();
  const ms = start.getUTCMilliseconds();

  const targetMonth = month + 1;
  const lastDayOfTargetMonth = new Date(
    Date.UTC(year, targetMonth + 1, 0),
  ).getUTCDate();
  const clampedDay = Math.min(day, lastDayOfTargetMonth);

  return new Date(
    Date.UTC(year, targetMonth, clampedDay, hours, minutes, seconds, ms),
  );
}

/**
 * Subtracts 1 calendar month in UTC from the given date (used for trailing
 * 1-month window calculations when no billing cycle anchor is present).
 */
export function subtractOneCalendarMonth(from: Date | string | number): Date {
  const ref = new Date(from);
  const year = ref.getUTCFullYear();
  const month = ref.getUTCMonth();
  const day = ref.getUTCDate();
  const hours = ref.getUTCHours();
  const minutes = ref.getUTCMinutes();
  const seconds = ref.getUTCSeconds();
  const ms = ref.getUTCMilliseconds();

  const targetMonth = month - 1;
  const lastDayOfTargetMonth = new Date(
    Date.UTC(year, targetMonth + 1, 0),
  ).getUTCDate();
  const clampedDay = Math.min(day, lastDayOfTargetMonth);

  return new Date(
    Date.UTC(year, targetMonth, clampedDay, hours, minutes, seconds, ms),
  );
}

export interface FixedWindowBoundaries {
  cycleStart5hMs: number;
  cycleStart7dMs: number;
  cycleStart30dMs: number;
  resetsAt5h: string;
  resetsAt7d: string;
  resetsAt30d: string;
}

export function computeFixedWindowBoundaries(
  anchorMs: number,
  nowMs: number = Date.now(),
): FixedWindowBoundaries {
  const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
  const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

  const cycleStart5hMs =
    anchorMs +
    Math.max(0, Math.floor((nowMs - anchorMs) / FIVE_HOURS_MS)) * FIVE_HOURS_MS;
  const cycleStart7dMs =
    anchorMs +
    Math.max(0, Math.floor((nowMs - anchorMs) / SEVEN_DAYS_MS)) * SEVEN_DAYS_MS;
  // The monthly cycle is fixed to the billing cycle anchor and expires/resets
  // exactly 1 calendar month after the anchor (matching Bachs monthly billing).
  const cycleStart30dMs = anchorMs;
  const nextMonthDate = addOneCalendarMonth(anchorMs);

  return {
    cycleStart5hMs,
    cycleStart7dMs,
    cycleStart30dMs,
    resetsAt5h: new Date(cycleStart5hMs + FIVE_HOURS_MS).toISOString(),
    resetsAt7d: new Date(cycleStart7dMs + SEVEN_DAYS_MS).toISOString(),
    resetsAt30d: nextMonthDate.toISOString(),
  };
}

export interface RollingWindowBoundaries {
  cutoff5hMs: number;
  cutoff7dMs: number;
  cutoff30dMs: number;
  resetsAt30d: string;
}

/**
 * Computes cutoffs for rolling/sliding windows.
 * A new subscription is a whole new cycle, so rolling windows cannot look back
 * before the active subscription cycle anchor (Math.max). This guarantees that
 * on renewal (anchorMs = now), all usage windows immediately reset to 100% capacity.
 */
export function computeRollingWindowBoundaries(
  anchorMs: number,
  nowMs: number = Date.now(),
): RollingWindowBoundaries {
  const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
  const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

  const cutoff5hMs = Math.max(nowMs - FIVE_HOURS_MS, anchorMs);
  const cutoff7dMs = Math.max(nowMs - SEVEN_DAYS_MS, anchorMs);
  const cutoff30dMs = anchorMs;

  return {
    cutoff5hMs,
    cutoff7dMs,
    cutoff30dMs,
    resetsAt30d: addOneCalendarMonth(anchorMs).toISOString(),
  };
}

/**
 * Calculates the exact reset/refill timestamp for a sliding window.
 * - If total spend >= limit (blocked): returns the exact timestamp when
 *   aging-out older transactions drops spend below the limit.
 * - If total spend > 0 and < limit: returns the timestamp when the oldest
 *   transaction in the window slides out and starts refilling.
 * - If total spend === 0: returns null (window is already 100% available).
 */
export function computeRollingResetTimestamp(
  txsAsc: { createdAt: Date | number; amountCents: number }[],
  totalSpendCents: number,
  limitCents: number,
  windowMs: number,
): string | null {
  if (totalSpendCents <= 0 || txsAsc.length === 0) {
    return null;
  }

  if (totalSpendCents >= limitCents) {
    let remaining = totalSpendCents;
    for (const tx of txsAsc) {
      const debitCost = Math.abs(tx.amountCents);
      remaining -= debitCost;
      if (remaining < limitCents) {
        const txTime =
          typeof tx.createdAt === "number"
            ? tx.createdAt
            : new Date(tx.createdAt).getTime();
        return new Date(txTime + windowMs).toISOString();
      }
    }
    const firstTxTime =
      typeof txsAsc[0].createdAt === "number"
        ? txsAsc[0].createdAt
        : new Date(txsAsc[0].createdAt).getTime();
    return new Date(firstTxTime + windowMs).toISOString();
  }

  const oldestTime =
    typeof txsAsc[0].createdAt === "number"
      ? txsAsc[0].createdAt
      : new Date(txsAsc[0].createdAt).getTime();
  return new Date(oldestTime + windowMs).toISOString();
}

export interface UsageWindowTotals {
  /** Total usage_debit spend in the current 5-hour window, USD cents. */
  last5HoursCents: number;
  /** Total usage_debit spend in the current 7-day window, USD cents. */
  last7DaysCents: number;
  /** Total usage_debit spend in the current 1-month window, USD cents. */
  last30DaysCents: number;
  /** Whether the user selected sliding ("rolling") or fixed boundary ("fixed") refill mode. */
  mode?: EntryWindowMode;
  resetsAt5h?: string | null;
  resetsAt7d?: string | null;
  resetsAt30d?: string | null;
}

/**
 * Grant-pool math (owner 2026-09-15: "when monthly subscription
 * expires, user credit expires along with it"). The pool tracks
 * unspent subscription-grant credit; usage consumes it FIRST, and when
 * a plan ends whatever remains of it is removed from the balance.
 * Paid top-up credit is never touched. Pure math, bun-testable.
 */
export function consumedFromGrantPool(
  costCents: number,
  grantPoolCents: number,
): number {
  if (costCents <= 0 || grantPoolCents <= 0) {
    return 0;
  }
  return Math.min(costCents, grantPoolCents);
}

/** How much credit to remove from the balance when a plan ends. */
export function expiredGrantCentsOnPlanEnd(
  balanceCents: number,
  grantPoolCents: number,
): number {
  if (grantPoolCents <= 0 || balanceCents <= 0) {
    return 0;
  }
  // Defensive min(): balance can briefly go negative (usage debits
  // don't block), so never remove more than actually exists.
  return Math.min(balanceCents, grantPoolCents);
}

/**
 * Should this paid plan auto-revert to Free? Pure policy (bun-testable).
 * Every paid plan expires exactly 1 calendar month after `billingCycleAnchor`
 * (matching Bachs' `billing_cycle: { interval: "month", frequency: 1 }`).
 * - Free (or no plan) never reverts -- nothing to revert.
 * - A NULL anchor means we never saw a renewal charge for this plan -- do NOT
 *   act on data we can't interpret.
 * - Strictly older than the 1-calendar-month expiry (`nowMs > expiresAtMs`)
 *   reverts; at or before `expiresAtMs` does not.
 */
export function shouldAutoRevertToFree(
  planId: string | null | undefined,
  billingCycleAnchor: Date | string | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!planId || planId === "free") {
    return false;
  }
  if (!billingCycleAnchor) {
    return false;
  }
  const anchorDate = new Date(billingCycleAnchor);
  if (Number.isNaN(anchorDate.getTime())) {
    return false;
  }
  const plan = getPlanDefinition(planId);
  const expiresAtMs =
    plan.cadence === "weekly"
      ? anchorDate.getTime() + 7 * 24 * 60 * 60 * 1000
      : addOneCalendarMonth(anchorDate).getTime();
  return nowMs > expiresAtMs;
}

/**
 * Pure policy for the subscription.disable / subscription.cancelled webhook:
 * should this user be downgraded to Free?
 */
export function shouldDowngradeOnSubscriptionDisable(
  currentPlan: string | null | undefined,
  currentSubscriptionCode: string | null | undefined,
  disabledSubscriptionCode: string,
): boolean {
  if (!currentPlan || currentPlan === "free") {
    return false;
  }
  return currentSubscriptionCode === disabledSubscriptionCode;
}

export function findExceededUsageWindow(
  totals: UsageWindowTotals,
  windows: PlanUsageWindows,
): ExceededUsageWindow {
  if (totals.last5HoursCents >= windows.fiveHourLimitCents) {
    return "fiveHour";
  }
  if (totals.last7DaysCents >= windows.weeklyLimitCents) {
    return "weekly";
  }
  if (totals.last30DaysCents >= windows.monthlyLimitCents) {
    return "monthly";
  }
  return null;
}

export interface PlanDefinition {
  id: PlanId;
  name: string;
  tier: PlanTierGroup;
  cadence: PlanCadence;
  /** Bachs billing cycle specification: { interval: "week" | "month", frequency: 1 } or null for Free. */
  bachsBillingCycle: { interval: "week" | "month"; frequency: 1 } | null;
  /** Fixed cycle length in days for weekly plans (7), or null for calendar-month / free plans. */
  cycleDays: number | null;
  /** Subscription price, in USD cents. 0 for the free plan. */
  priceUsdCents: number;
  /** Base credit balance granted on signup (free) or each renewal (100% of price for paid), in USD cents. */
  creditGrantCents: number;
  /** "starter-only" restricts to free/flash models; "all" is unrestricted. */
  modelAccess: "starter-only" | "all";
  /** Managed background features share ordinary credits and workspace quotas. */
  managedFeatures: { automations: boolean; prReviews: boolean };
  /** Optional daily prompt cap (e.g. 5 for Free). */
  dailyPromptLimit?: number | null;
  /** Max background chat run duration label shown in pricing/billing UI. */
  backgroundRunLabel: string;
  /** Max concurrent Boxd VMs allowed. */
  maxConcurrentVms: number;
  /** Max total active vCPUs across all concurrent VMs. */
  maxConcurrentVcpus: number;
  /** Included Boxd sandbox vCPU-hours per cycle (1x4 = 1x, 2x8 = 2x, 4x16 = 4x). */
  sandboxHoursCap: number;
  /** R2 workspace snapshot retention days. */
  snapshotRetentionDays: number;
  /** Optional usage pacing windows (5h burst / 7d weekly / cycle). */
  usageWindows?: PlanUsageWindows;
  /** Bachs product id (prod_...). */
  bachsProductId: string | null;
}

export const PLAN_CATALOG: Record<PlanId, PlanDefinition> = {
  free: {
    id: "free",
    name: "Free",
    tier: "free",
    cadence: "free",
    bachsBillingCycle: null,
    cycleDays: null,
    priceUsdCents: 0,
    creditGrantCents: 50, // $0.50 starter credit
    modelAccess: "starter-only",
    managedFeatures: { automations: false, prReviews: false },
    dailyPromptLimit: 5,
    backgroundRunLabel: "30 min / chat",
    maxConcurrentVms: 1,
    maxConcurrentVcpus: 1,
    sandboxHoursCap: 2, // 2 vCPU-hrs hard cap
    snapshotRetentionDays: 7,
    bachsProductId: null,
  },
  sprint_weekly: {
    id: "sprint_weekly",
    name: "Sprint",
    tier: "sprint",
    cadence: "weekly",
    bachsBillingCycle: { interval: "week", frequency: 1 },
    cycleDays: 7,
    priceUsdCents: 150, // $1.50 / 7d
    creditGrantCents: 150, // 100% base credit
    modelAccess: "all",
    managedFeatures: { automations: true, prReviews: true },
    dailyPromptLimit: null,
    backgroundRunLabel: "4 hrs / chat",
    maxConcurrentVms: 1,
    maxConcurrentVcpus: 1,
    sandboxHoursCap: 6, // 6 vCPU-hrs
    snapshotRetentionDays: 7,
    usageWindows: {
      fiveHourLimitCents: 60, // 40% burst
      weeklyLimitCents: 150,
      monthlyLimitCents: 150,
    },
    bachsProductId:
      process.env.BACHS_SPRINT_WEEKLY_PRODUCT_ID?.trim() ||
      process.env.BACHS_PLUS_PRODUCT_ID?.trim() ||
      "prod_ddeee2a64adf4e8d8860",
  },
  sprint_monthly: {
    id: "sprint_monthly",
    name: "Sprint",
    tier: "sprint",
    cadence: "monthly",
    bachsBillingCycle: { interval: "month", frequency: 1 },
    cycleDays: null,
    priceUsdCents: 400, // $4.00 / month
    creditGrantCents: 400, // 100% base credit
    modelAccess: "all",
    managedFeatures: { automations: true, prReviews: true },
    dailyPromptLimit: null,
    backgroundRunLabel: "4 hrs / chat",
    maxConcurrentVms: 1,
    maxConcurrentVcpus: 1,
    sandboxHoursCap: 12, // 12 vCPU-hrs
    snapshotRetentionDays: 14,
    usageWindows: {
      fiveHourLimitCents: 100, // 25% burst
      weeklyLimitCents: 150, // continuous 7-day weekly pacing
      monthlyLimitCents: 400,
    },
    bachsProductId:
      process.env.BACHS_SPRINT_MONTHLY_PRODUCT_ID?.trim() ||
      process.env.BACHS_PLUS_PRODUCT_ID?.trim() ||
      "prod_ddeee2a64adf4e8d8860",
  },
  builder_weekly: {
    id: "builder_weekly",
    name: "Builder",
    tier: "builder",
    cadence: "weekly",
    bachsBillingCycle: { interval: "week", frequency: 1 },
    cycleDays: 7,
    priceUsdCents: 350, // $3.50 / 7d
    creditGrantCents: 350, // 100% base credit
    modelAccess: "all",
    managedFeatures: { automations: true, prReviews: true },
    dailyPromptLimit: null,
    backgroundRunLabel: "16 hrs / chat",
    maxConcurrentVms: 3,
    maxConcurrentVcpus: 3,
    sandboxHoursCap: 10, // 10 vCPU-hrs
    snapshotRetentionDays: 14,
    usageWindows: {
      fiveHourLimitCents: 105, // 30% burst
      weeklyLimitCents: 350,
      monthlyLimitCents: 350,
    },
    bachsProductId:
      process.env.BACHS_BUILDER_WEEKLY_PRODUCT_ID?.trim() ||
      process.env.BACHS_BUILDER_PRODUCT_ID?.trim() ||
      "prod_0ee1234af4d84b01a84a",
  },
  builder_monthly: {
    id: "builder_monthly",
    name: "Builder",
    tier: "builder",
    cadence: "monthly",
    bachsBillingCycle: { interval: "month", frequency: 1 },
    cycleDays: null,
    priceUsdCents: 1000, // $10.00 / month
    creditGrantCents: 1000, // 100% base credit
    modelAccess: "all",
    managedFeatures: { automations: true, prReviews: true },
    dailyPromptLimit: null,
    backgroundRunLabel: "16 hrs / chat",
    maxConcurrentVms: 3,
    maxConcurrentVcpus: 3,
    sandboxHoursCap: 20, // 20 vCPU-hrs
    snapshotRetentionDays: 14,
    usageWindows: {
      fiveHourLimitCents: 200, // 20% 5-hour burst cap
      weeklyLimitCents: 250, // 25% continuous 7-day weekly pacing
      monthlyLimitCents: 1000,
    },
    bachsProductId:
      process.env.BACHS_BUILDER_MONTHLY_PRODUCT_ID?.trim() ||
      process.env.BACHS_BUILDER_PRODUCT_ID?.trim() ||
      "prod_0ee1234af4d84b01a84a",
  },
  scale_weekly: {
    id: "scale_weekly",
    name: "Scale",
    tier: "scale",
    cadence: "weekly",
    bachsBillingCycle: { interval: "week", frequency: 1 },
    cycleDays: 7,
    priceUsdCents: 800, // $8.00 / 7d
    creditGrantCents: 800, // 100% base credit
    modelAccess: "all",
    managedFeatures: { automations: true, prReviews: true },
    dailyPromptLimit: null,
    backgroundRunLabel: "24 hrs / chat",
    maxConcurrentVms: 6,
    maxConcurrentVcpus: 8,
    sandboxHoursCap: 20, // 20 vCPU-hrs (20h@1x4 / 10h@2x8 / 5h@4x16)
    snapshotRetentionDays: 30,
    usageWindows: {
      fiveHourLimitCents: 280, // 35% 5-hour burst cap
      weeklyLimitCents: 800, // no weekly split lock
      monthlyLimitCents: 800,
    },
    bachsProductId:
      process.env.BACHS_SCALE_WEEKLY_PRODUCT_ID?.trim() ||
      "prod_7db0c6044eb54e9497e3",
  },
  scale_monthly: {
    id: "scale_monthly",
    name: "Scale",
    tier: "scale",
    cadence: "monthly",
    bachsBillingCycle: { interval: "month", frequency: 1 },
    cycleDays: null,
    priceUsdCents: 2500, // $25.00 / month
    creditGrantCents: 2500, // 100% base credit
    modelAccess: "all",
    managedFeatures: { automations: true, prReviews: true },
    dailyPromptLimit: null,
    backgroundRunLabel: "24 hrs / chat",
    maxConcurrentVms: 6,
    maxConcurrentVcpus: 8,
    sandboxHoursCap: 60, // 60 vCPU-hrs (60h@1x4 / 30h@2x8 / 15h@4x16)
    snapshotRetentionDays: 30,
    usageWindows: {
      fiveHourLimitCents: 875, // 35% 5-hour burst cap
      weeklyLimitCents: 2500, // no weekly split lock
      monthlyLimitCents: 2500,
    },
    bachsProductId:
      process.env.BACHS_SCALE_MONTHLY_PRODUCT_ID?.trim() ||
      "prod_7436be95761d4ab5a071",
  },
  // Legacy plan IDs retained for backwards compatibility with existing DB rows:
  plus: {
    id: "plus",
    name: "Sprint",
    tier: "sprint",
    cadence: "monthly",
    bachsBillingCycle: { interval: "month", frequency: 1 },
    cycleDays: null,
    priceUsdCents: 400,
    creditGrantCents: 400,
    modelAccess: "all",
    managedFeatures: { automations: true, prReviews: true },
    dailyPromptLimit: null,
    backgroundRunLabel: "4 hrs / chat",
    maxConcurrentVms: 1,
    maxConcurrentVcpus: 1,
    sandboxHoursCap: 12,
    snapshotRetentionDays: 14,
    usageWindows: {
      fiveHourLimitCents: 100,
      weeklyLimitCents: 150,
      monthlyLimitCents: 400,
    },
    bachsProductId:
      process.env.BACHS_PLUS_PRODUCT_ID?.trim() || "prod_ddeee2a64adf4e8d8860",
  },
  entry: {
    id: "entry",
    name: "Builder",
    tier: "builder",
    cadence: "monthly",
    bachsBillingCycle: { interval: "month", frequency: 1 },
    cycleDays: null,
    priceUsdCents: 1000,
    creditGrantCents: 1000,
    modelAccess: "all",
    managedFeatures: { automations: true, prReviews: true },
    dailyPromptLimit: null,
    backgroundRunLabel: "16 hrs / chat",
    maxConcurrentVms: 3,
    maxConcurrentVcpus: 3,
    sandboxHoursCap: 20,
    snapshotRetentionDays: 14,
    usageWindows: {
      fiveHourLimitCents: 200,
      weeklyLimitCents: 250,
      monthlyLimitCents: 1000,
    },
    bachsProductId:
      process.env.BACHS_BUILDER_PRODUCT_ID?.trim() ||
      "prod_0ee1234af4d84b01a84a",
  },
  pro: {
    id: "pro",
    name: "Builder",
    tier: "builder",
    cadence: "monthly",
    bachsBillingCycle: { interval: "month", frequency: 1 },
    cycleDays: null,
    priceUsdCents: 2000,
    creditGrantCents: 2000,
    modelAccess: "all",
    managedFeatures: { automations: true, prReviews: true },
    dailyPromptLimit: null,
    backgroundRunLabel: "16 hrs / chat",
    maxConcurrentVms: 3,
    maxConcurrentVcpus: 3,
    sandboxHoursCap: 20,
    snapshotRetentionDays: 30,
    bachsProductId: "prod_7db0c6044eb54e9497e3",
  },
  max: {
    id: "max",
    name: "Scale",
    tier: "scale",
    cadence: "monthly",
    bachsBillingCycle: { interval: "month", frequency: 1 },
    cycleDays: null,
    priceUsdCents: 2500,
    creditGrantCents: 2500,
    modelAccess: "all",
    managedFeatures: { automations: true, prReviews: true },
    dailyPromptLimit: null,
    backgroundRunLabel: "24 hrs / chat",
    maxConcurrentVms: 6,
    maxConcurrentVcpus: 8,
    sandboxHoursCap: 60,
    snapshotRetentionDays: 30,
    bachsProductId: "prod_7436be95761d4ab5a071",
  },
};

export const PLAN_IDS = Object.keys(PLAN_CATALOG) as PlanId[];
export const ACTIVE_PLAN_IDS: readonly PlanId[] = [
  "free",
  "sprint_weekly",
  "sprint_monthly",
  "builder_weekly",
  "builder_monthly",
  "scale_weekly",
  "scale_monthly",
];

/**
 * Normalizes a persisted or incoming plan identifier, mapping legacy `"goat"`
 * rows/payloads to `"entry"`.
 */
export function normalizePlanId(
  planId: string | null | undefined,
): PlanId | null {
  if (typeof planId !== "string" || !planId) return null;
  if (planId === "goat") return "entry";
  if (Object.hasOwn(PLAN_CATALOG, planId)) return planId as PlanId;
  return null;
}

/**
 * Rates used to lock exact local-currency prices for ONE-TIME checkouts.
 */
export const LOCAL_CURRENCY_RATES: Record<string, number> = {
  // Localized NGN rate (~10% below ~₦1,500/$1 market rate) so USD checkout
  // stays slightly higher than Naira for Nigerian users.
  NGN: 1350,
  GHS: 11.632012,
  KES: 129.660848,
};

/**
 * Clean, rounded Naira (NGN) prices for each one-time plan pass (~10% below
 * the ~₦1,500/$1 market rate so USD is slightly higher than NGN).
 */
export const PLAN_NAIRA_PRICES: Partial<Record<PlanId, number>> = {
  free: 0,
  sprint_weekly: 2000,
  sprint_monthly: 5400,
  builder_weekly: 4700,
  builder_monthly: 13500,
  scale_weekly: 10800,
  scale_monthly: 33500,
  plus: 5400,
  entry: 13500,
  pro: 27000,
  max: 33500,
};

/** Returns the whole-Naira price for a plan (falling back to rounded FX conversion). */
export function resolvePlanNairaPrice(
  planId: string,
  priceUsdCents: number,
): number {
  const normalized = normalizePlanId(planId);
  if (normalized && typeof PLAN_NAIRA_PRICES[normalized] === "number") {
    return PLAN_NAIRA_PRICES[normalized]!;
  }
  if (priceUsdCents <= 0) return 0;
  const raw = (priceUsdCents / 100) * LOCAL_CURRENCY_RATES.NGN;
  return Math.round(raw / 100) * 100;
}

/** Returns the whole-Naira price for a USD credit top-up amount (in cents). */
export function resolveTopupNairaPrice(usdCents: number): number {
  if (usdCents <= 0) return 0;
  return Math.round(((usdCents / 100) * LOCAL_CURRENCY_RATES.NGN) / 50) * 50;
}

/** Exact local prices for a USD amount, ready for a checkout's currency_options. */
export function localCurrencyOptionsFor(
  usdCents: number,
): Record<string, string> {
  const usd = usdCents / 100;
  return Object.fromEntries(
    Object.entries(LOCAL_CURRENCY_RATES).map(([currency, rate]) => [
      currency,
      (Math.round(usd * rate * 100) / 100).toFixed(2),
    ]),
  );
}

/** Exact local prices for a one-time plan pass, using clean Naira pricing for NGN. */
export function localCurrencyOptionsForPlan(
  plan: Pick<PlanDefinition, "id" | "priceUsdCents">,
): Record<string, string> {
  const base = localCurrencyOptionsFor(plan.priceUsdCents);
  const ngn = resolvePlanNairaPrice(plan.id, plan.priceUsdCents);
  return {
    ...base,
    NGN: ngn.toFixed(2),
  };
}

let cachedProductIds: Record<string, string> | null | undefined;

function environmentProductIds(): Record<string, string> | null {
  if (cachedProductIds !== undefined) {
    return cachedProductIds;
  }

  const raw = process.env.BACHS_PRODUCT_IDS;
  if (!raw) {
    cachedProductIds = null;
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    cachedProductIds =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, string>)
        : null;
  } catch {
    cachedProductIds = null;
  }

  return cachedProductIds;
}

/** The product id to sell for a plan in the current environment. */
export function resolveProductIdForPlan(plan: PlanDefinition): string | null {
  return (
    environmentProductIds()?.[plan.id] ??
    (plan.id === "entry" ? environmentProductIds()?.goat : undefined) ??
    plan.bachsProductId
  );
}

/** Reverse lookup, for resolving a webhook's product_id back to a plan. */
export function resolvePlanForProductId(
  productId: string | null | undefined,
): PlanId | null {
  if (!productId) {
    return null;
  }

  const fromEnvironment = Object.entries(environmentProductIds() ?? {}).find(
    ([, id]) => id === productId,
  );
  if (fromEnvironment) {
    const normalized = normalizePlanId(fromEnvironment[0]);
    if (normalized) {
      return normalized;
    }
  }

  return (
    Object.values(PLAN_CATALOG).find(
      (plan) => plan.bachsProductId === productId,
    )?.id ?? null
  );
}

export function getPlanDefinition(
  planId: string | null | undefined,
): PlanDefinition {
  const normalized = normalizePlanId(planId);
  return normalized ? PLAN_CATALOG[normalized] : PLAN_CATALOG.free;
}

export function isPlanId(value: string | null | undefined): value is PlanId {
  return !!value && value in PLAN_CATALOG;
}
