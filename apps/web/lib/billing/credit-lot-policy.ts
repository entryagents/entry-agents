/**
 * Credit lots: every credit grant is tracked as its own bucket with an
 * explicit expiration timestamp.
 *
 * Expiration rules:
 *   - Monthly plan (`plan`): exact end of the 1-month billing cycle.
 *   - Free (`free`): 30 days from signup.
 *   - Gifted (`gifted`): 90 days (3 months) from grant.
 *   - Purchased (`purchased`): never expires (100-year sentinel for FEFO order).
 *
 * Consumption order (First-Expiring, First-Out / FEFO):
 *   1. Earliest `expiresAt` first across all active non-expired lots, so no
 *      credit is ever left unused when its expiration date is lower.
 *   2. Ties on the same `expiresAt` break in order:
 *      free -> plan -> gifted -> purchased -> oldest createdAt.
 *
 * Pure module: no database access, safe to unit test directly.
 */

export type CreditLotKind = "plan" | "free" | "gifted" | "purchased";

const DAY_MS = 24 * 60 * 60 * 1000;

export const FREE_CREDIT_TTL_DAYS = 30;
export const GIFTED_CREDIT_TTL_DAYS = 90;
/** Extra Credits (pay-as-you-go top-ups) never expire. */
export const PURCHASED_CREDIT_TTL_DAYS = 36_500;

const KIND_TIE_PRIORITY: Record<CreditLotKind, number> = {
  free: 0,
  plan: 1,
  gifted: 2,
  purchased: 3,
};

export interface SpendableLot {
  id: string;
  kind: CreditLotKind;
  remainingCents: number;
  expiresAt: Date;
  createdAt: Date;
}

/**
 * Earliest-expiry-first (FEFO) comparator.
 * Ties on the exact same expiry timestamp break: free -> plan -> gifted -> purchased.
 */
export function compareLotsForSpend(a: SpendableLot, b: SpendableLot): number {
  const byExpiry = a.expiresAt.getTime() - b.expiresAt.getTime();
  if (byExpiry !== 0) return byExpiry;
  const byKind = KIND_TIE_PRIORITY[a.kind] - KIND_TIE_PRIORITY[b.kind];
  if (byKind !== 0) return byKind;
  return a.createdAt.getTime() - b.createdAt.getTime();
}

export interface SpendAllocation {
  takes: { id: string; cents: number }[];
  overflowCents: number;
}

/** Splits `amountCents` across active non-expired lots in FEFO order. */
export function allocateSpend(
  lots: SpendableLot[],
  amountCents: number,
  now: Date,
): SpendAllocation {
  return allocateLots(
    lots.filter((l) => l.expiresAt.getTime() > now.getTime()),
    amountCents,
  );
}

/**
 * Reconcile against a balance that was already debited, not a new spend.
 * Include expired lots in FEFO order: otherwise an already-accounted expired
 * grant would be charged again while consuming unrelated live purchased credit.
 */
export function allocateReconciliation(
  lots: SpendableLot[],
  excessCents: number,
): SpendAllocation {
  return allocateLots(lots, excessCents);
}

function allocateLots(
  lots: SpendableLot[],
  amountCents: number,
): SpendAllocation {
  let left = Math.max(0, amountCents);
  const takes: { id: string; cents: number }[] = [];
  const ordered = lots
    .filter((l) => l.remainingCents > 0)
    .sort(compareLotsForSpend);
  for (const lot of ordered) {
    if (left <= 0) break;
    const cents = Math.min(left, lot.remainingCents);
    takes.push({ id: lot.id, cents });
    left -= cents;
  }
  return { takes, overflowCents: left };
}

export function lotKindForTransaction(type: string): CreditLotKind | null {
  switch (type) {
    case "signup_trial":
      return "free";
    case "subscription_grant":
      return "plan";
    case "topup":
    case "refund":
      return "purchased";
    case "admin_adjustment":
      return "gifted";
    default:
      return null;
  }
}

/** Plan credit expires at the exact end of its billing cycle. */
export function planLotExpiry(periodEnd: Date): Date {
  return periodEnd;
}

export function expiryForNewLot(
  kind: Exclude<CreditLotKind, "plan">,
  now: Date,
): Date {
  const days =
    kind === "free"
      ? FREE_CREDIT_TTL_DAYS
      : kind === "gifted"
        ? GIFTED_CREDIT_TTL_DAYS
        : PURCHASED_CREDIT_TTL_DAYS;
  return new Date(now.getTime() + days * DAY_MS);
}

export interface LegacySplitInput {
  balanceCents: number;
  planGrantBalanceCents: number;
  isPaidPlan: boolean;
  /** Top-ups bought within the last 90 days. */
  activeTopUps: { cents: number; at: Date }[];
  netGiftedCents: number;
  signupTrialCents: number;
  userCreatedAt: Date;
  planPeriodEnd: Date | null;
  now: Date;
}

export interface LegacyLotSeed {
  kind: CreditLotKind;
  cents: number;
  expiresAt: Date;
}

/**
 * One-time split of a pre-lots balance into individual credit lots:
 * - Plan credit keeps its real billing-cycle end date.
 * - Purchased top-ups keep each top-up's real 90-day expiry date.
 * - Gifted credit gets 90 days (3 months).
 * - Free trial credit gets 30 days from signup.
 * - Any unattributed remainder goes to gifted (90 days), never to free.
 */
export function splitLegacyBalance(input: LegacySplitInput): LegacyLotSeed[] {
  const { now } = input;
  const seeds: LegacyLotSeed[] = [];
  let remaining = Math.max(0, input.balanceCents);

  const take = (want: number) => {
    const cents = Math.min(remaining, Math.max(0, want));
    remaining -= cents;
    return cents;
  };

  const plan = take(input.planGrantBalanceCents);
  if (plan > 0) {
    seeds.push({
      kind: "plan",
      cents: plan,
      expiresAt: input.planPeriodEnd
        ? planLotExpiry(input.planPeriodEnd)
        : expiryForNewLot("free", now),
    });
  }

  // Oldest top-ups were spent first, so remaining top-up balance belongs to
  // the newest purchases. Each keeps its own 90-day expiry.
  const topUps = [...input.activeTopUps].sort(
    (x, y) => y.at.getTime() - x.at.getTime(),
  );
  for (const t of topUps) {
    const cents = take(t.cents);
    if (cents > 0) {
      seeds.push({
        kind: "purchased",
        cents,
        expiresAt: expiryForNewLot("purchased", t.at),
      });
    }
  }

  const gifted = take(input.netGiftedCents);
  if (gifted > 0) {
    seeds.push({
      kind: "gifted",
      cents: gifted,
      expiresAt: expiryForNewLot("gifted", now),
    });
  }

  const free = take(input.signupTrialCents);
  if (free > 0) {
    seeds.push({
      kind: "free",
      cents: free,
      expiresAt: expiryForNewLot("free", input.userCreatedAt),
    });
  }

  // Unattributed remainder (e.g. legacy rolled-over credits) is never
  // dumped into Free trial credit — give it a 90-day gifted lot.
  if (remaining > 0) {
    seeds.push({
      kind: "gifted",
      cents: remaining,
      expiresAt: expiryForNewLot("gifted", now),
    });
  }

  return seeds;
}
