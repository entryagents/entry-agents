/**
 * Authoritative calendar-month & weekly billing cycle boundaries anchored to Bachs
 * (`interval: "month", frequency: 1` for monthly plans; `interval: "week", frequency: 1`
 * for weekly plans), plus continuous 7-day weekly pacing inside a 30/31-day calendar month.
 *
 * Pure module: zero database imports, deterministic and DST-immune in UTC.
 */

export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export type BillingCycleCadence = "free" | "weekly" | "monthly";

export interface BachsPeriodTimestamps {
  currentPeriodStart?: Date | string | number | null;
  currentPeriodEnd?: Date | string | number | null;
  previouslyBilledAt?: Date | string | number | null;
  nextBilledAt?: Date | string | number | null;
}

export interface ResolvedBillingPeriod {
  periodStart: Date;
  periodEnd: Date;
  source: "bachs" | "anchored";
  /** Number of whole calendar months or 7-day weeks elapsed since billingAnchorAt (anchored mode). */
  cycleIndex: number;
}

export interface ActiveWeeklyPacingWindow {
  windowIndex: number;
  windowStart: Date;
  windowEnd: Date;
  /** True for Days 29–31 inside a 30/31-day calendar month (clamped to periodEnd). */
  isRemainderWindow: boolean;
}

function toValidDate(
  value: Date | string | number | null | undefined,
): Date | null {
  if (value === null || value === undefined) return null;
  const parsed = value instanceof Date ? new Date(value) : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Adds `monthsToAdd` calendar months in UTC relative to an immutable `anchorDate`,
 * clamping to the last valid day of the target month so end-of-month anchors never
 * drift (Jan 31 -> Feb 28/29 -> Mar 31 -> Apr 30).
 */
export function addAnchoredUtcMonths(
  anchorDate: Date | string | number,
  monthsToAdd: number,
): Date {
  const anchor = toValidDate(anchorDate);
  if (!anchor) {
    throw new Error(`Invalid anchorDate: ${String(anchorDate)}`);
  }
  const safeMonths = Number.isFinite(monthsToAdd) ? Math.trunc(monthsToAdd) : 0;
  const year = anchor.getUTCFullYear();
  const month = anchor.getUTCMonth();
  const day = anchor.getUTCDate();
  const hours = anchor.getUTCHours();
  const minutes = anchor.getUTCMinutes();
  const seconds = anchor.getUTCSeconds();
  const ms = anchor.getUTCMilliseconds();

  const totalMonths = year * 12 + month + safeMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;
  const lastDayOfTargetMonth = new Date(
    Date.UTC(targetYear, targetMonth + 1, 0),
  ).getUTCDate();
  const clampedDay = Math.min(day, lastDayOfTargetMonth);

  return new Date(
    Date.UTC(targetYear, targetMonth, clampedDay, hours, minutes, seconds, ms),
  );
}

/**
 * Reports the recorded paid pass, not a recurring usage/pacing window.
 * A legacy account without provider periods has a single pass starting at
 * its last billing cycle anchor. Advancing it with now would invent a renewal.
 * Use the same anchor and cadence as entitlement expiry. Provider status
 * events can change period dates without a collection, including end-only
 * updates where the old start still matches the anchor.
 */
export function resolvePaidPassPeriod(params: {
  cadence: BillingCycleCadence;
  billingCycleAnchor?: Date | string | number | null;
}): { periodStart: Date; periodEnd: Date } | null {
  if (params.cadence === "free") return null;

  const anchor = toValidDate(params.billingCycleAnchor);
  if (!anchor) return null;
  return {
    periodStart: anchor,
    periodEnd:
      params.cadence === "weekly"
        ? new Date(anchor.getTime() + SEVEN_DAYS_MS)
        : addAnchoredUtcMonths(anchor, 1),
  };
}

/** Durable Free allowance epoch. A missing paid/free billing anchor must
 * never advance to the time of each request, and a known ended paid pass
 * must not count its usage toward the subsequent Free allowance. */
export function resolveFreeSandboxAnchor(params: {
  accountCreatedAt: Date | string | number;
  billingAnchorAt?: Date | string | number | null;
  lastPaidPassEndedAt?: Date | string | number | null;
  now?: Date | string | number;
}): Date {
  const now = toValidDate(params.now) ?? new Date();
  const candidates = [
    toValidDate(params.accountCreatedAt),
    toValidDate(params.billingAnchorAt),
    toValidDate(params.lastPaidPassEndedAt),
  ].filter((date): date is Date => date !== null && date <= now);
  if (!candidates.length)
    throw new Error("Free sandbox allowance epoch unavailable");
  return new Date(Math.max(...candidates.map((date) => date.getTime())));
}

/** Sandbox hours and overflow debits belong to the paid pass that supplied
 * the allowance. Status webhooks can retain an older provider period, and
 * rolling to the next calendar window would invent a fresh pass.
 * For legacy accounts without a paid anchor, retain the anchored pacing
 * fallback; provider status timestamps never establish an allowance. */
export function resolveSandboxUsagePeriod(params: {
  cadence: BillingCycleCadence;
  billingCycleAnchor?: Date | string | number | null;
  billingAnchorAt?: Date | string | number | null;
  now?: Date | string | number;
}): { periodStart: Date; periodEnd: Date } {
  return (
    resolvePaidPassPeriod({
      cadence: params.cadence,
      billingCycleAnchor: params.billingCycleAnchor,
    }) ??
    resolveBillingPeriod({
      cadence: params.cadence,
      billingAnchorAt: params.billingCycleAnchor ?? params.billingAnchorAt,
      now: params.now,
    })
  );
}

/**
 * Resolves the authoritative `[periodStart, periodEnd)` billing window:
 * 1. Primary (Paid Bachs subscriptions): trusts verified Bachs UTC boundaries
 *    (`current_period_start` / `current_period_end`, fallback `previously_billed_at` /
 *    `next_billed_at`) verbatim whenever valid (`end > start`).
 * 2. Fallback (`free`, manual admin grants, tests): advances cleanly from an
 *    immutable `billingAnchorAt` timestamp (monthly -> anchored UTC months;
 *    weekly -> exact `7 * 86,400,000 ms` UTC, DST-immune).
 */
export function resolveBillingPeriod(params: {
  cadence: BillingCycleCadence;
  billingAnchorAt?: Date | string | number | null;
  bachs?: BachsPeriodTimestamps | null;
  now?: Date | string | number;
}): ResolvedBillingPeriod {
  const now = toValidDate(params.now) ?? new Date();

  // 1. Primary: verified Bachs UTC timestamps
  const bachsStart =
    toValidDate(params.bachs?.currentPeriodStart) ??
    toValidDate(params.bachs?.previouslyBilledAt);
  const bachsEnd =
    toValidDate(params.bachs?.currentPeriodEnd) ??
    toValidDate(params.bachs?.nextBilledAt);
  if (bachsStart && bachsEnd && bachsEnd.getTime() > bachsStart.getTime()) {
    return {
      periodStart: bachsStart,
      periodEnd: bachsEnd,
      source: "bachs",
      cycleIndex: 0,
    };
  }

  // 2. Fallback: anchored UTC computation
  const anchor = toValidDate(params.billingAnchorAt) ?? now;

  if (params.cadence === "weekly") {
    const elapsedMs = now.getTime() - anchor.getTime();
    const cycleIndex =
      elapsedMs >= 0 ? Math.floor(elapsedMs / SEVEN_DAYS_MS) : 0;
    const periodStart = new Date(anchor.getTime() + cycleIndex * SEVEN_DAYS_MS);
    const periodEnd = new Date(periodStart.getTime() + SEVEN_DAYS_MS);
    return {
      periodStart,
      periodEnd,
      source: "anchored",
      cycleIndex,
    };
  }

  // Monthly & Free (30/31-day calendar month from immutable anchor)
  if (now.getTime() <= anchor.getTime()) {
    return {
      periodStart: anchor,
      periodEnd: addAnchoredUtcMonths(anchor, 1),
      source: "anchored",
      cycleIndex: 0,
    };
  }

  // Estimate month delta from anchor, then adjust by +-1 to bracket `now`
  let cycleIndex =
    (now.getUTCFullYear() - anchor.getUTCFullYear()) * 12 +
    (now.getUTCMonth() - anchor.getUTCMonth());
  if (cycleIndex < 0) cycleIndex = 0;

  while (
    addAnchoredUtcMonths(anchor, cycleIndex).getTime() > now.getTime() &&
    cycleIndex > 0
  ) {
    cycleIndex -= 1;
  }
  while (
    addAnchoredUtcMonths(anchor, cycleIndex + 1).getTime() <= now.getTime()
  ) {
    cycleIndex += 1;
  }

  return {
    periodStart: addAnchoredUtcMonths(anchor, cycleIndex),
    periodEnd: addAnchoredUtcMonths(anchor, cycleIndex + 1),
    source: "anchored",
    cycleIndex,
  };
}

/**
 * Slices continuous 7-day weekly pacing windows inside a calendar month
 * `[periodStart, periodEnd)`:
 * - windowIndex 0: Days 1–7
 * - windowIndex 1: Days 8–14
 * - windowIndex 2: Days 15–21
 * - windowIndex 3: Days 22–28
 * - windowIndex 4: Days 29–31 (clamped to `periodEnd`)
 *
 * Callers enforce `spendable = Math.min(weeklyWindowRemaining, monthlyPoolRemaining)`
 * so moderate users keep shipping on Days 29–31 while heavy users who already spent
 * 100% by Day 28 have $0 monthly pool remaining.
 */
export function getActiveWeeklyPacingWindow(
  periodStartInput: Date | string | number,
  periodEndInput: Date | string | number,
  nowInput: Date | string | number = Date.now(),
): ActiveWeeklyPacingWindow {
  const periodStart = toValidDate(periodStartInput) ?? new Date();
  const periodEnd =
    toValidDate(periodEndInput) ?? addAnchoredUtcMonths(periodStart, 1);
  const now = toValidDate(nowInput) ?? new Date();

  const clampedNowMs = Math.min(
    Math.max(now.getTime(), periodStart.getTime()),
    Math.max(periodStart.getTime(), periodEnd.getTime() - 1),
  );
  const elapsedMs = Math.max(0, clampedNowMs - periodStart.getTime());
  const windowIndex = Math.floor(elapsedMs / SEVEN_DAYS_MS);
  const windowStartMs = periodStart.getTime() + windowIndex * SEVEN_DAYS_MS;
  const rawWindowEndMs = windowStartMs + SEVEN_DAYS_MS;
  const windowEndMs = Math.min(rawWindowEndMs, periodEnd.getTime());

  return {
    windowIndex,
    windowStart: new Date(windowStartMs),
    windowEnd: new Date(windowEndMs),
    isRemainderWindow: windowIndex >= 4 || rawWindowEndMs > periodEnd.getTime(),
  };
}

/**
 * Computes spendable cents for a monthly plan with continuous 7-day weekly pacing.
 */
export function computeWeeklyPacedSpendableCents(params: {
  weeklyLimitCents: number;
  spentInActiveWeeklyWindowCents: number;
  monthlyPoolRemainingCents: number;
}): number {
  const weeklyRemaining = Math.max(
    0,
    Math.floor(params.weeklyLimitCents) -
      Math.max(0, Math.floor(params.spentInActiveWeeklyWindowCents)),
  );
  const monthlyRemaining = Math.max(
    0,
    Math.floor(params.monthlyPoolRemainingCents),
  );
  return Math.min(weeklyRemaining, monthlyRemaining);
}

/**
 * Deterministic idempotency key per `(bachsSubscriptionId, periodStart)` so repeated
 * `customer.subscription.updated` or `invoice.paid` webhooks never double-mint credits.
 */
export function buildSubscriptionCycleIdempotencyKey(params: {
  subscriptionId: string;
  periodStart: Date | string | number;
}): string {
  const start = toValidDate(params.periodStart);
  const iso = start ? start.toISOString() : "unknown";
  return `sub_cycle:${params.subscriptionId}:${iso}`;
}

/**
 * Returns true if a Bachs subscription status is eligible to mint/retain paid cycle credits.
 * Never mint next cycle's lot while `past_due` or `unpaid` or `canceled`.
 */
export function isSubscriptionStatusEligibleForGrant(
  status: string | null | undefined,
): boolean {
  if (!status) return true;
  const normalized = status.toLowerCase();
  return normalized === "active" || normalized === "trialing";
}
