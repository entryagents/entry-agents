/**
 * Credit lots: every grant is its own bucket with its own expiry date.
 *
 * Spend order:
 *   1. Free credit first (it is the smallest and the first to lapse).
 *   2. Then whichever lot expires soonest (first-expiring, first-out), so no
 *      credit lapses unused while a longer-lived lot is being spent.
 *   3. Ties on the same expiry go plan, gifted, purchased.
 *
 * Pure module: no database access, safe to unit test.
 */

export type CreditLotKind = "plan" | "free" | "gifted" | "purchased";

const DAY_MS = 24 * 60 * 60 * 1000;

export const FREE_CREDIT_TTL_DAYS = 30;
export const GIFTED_CREDIT_TTL_DAYS = 90;
export const PURCHASED_CREDIT_TTL_DAYS = 90;
/** Plan credit outlives the billing cycle slightly so a late renewal never strands it. */
export const PLAN_CREDIT_GRACE_DAYS = 3;
/** Minimum remaining life given to credit that existed before lots were introduced. */
export const LEGACY_MIN_REMAINING_DAYS = 14;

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

export function compareLotsForSpend(a: SpendableLot, b: SpendableLot): number {
  if (a.kind === "free" && b.kind !== "free") return -1;
  if (b.kind === "free" && a.kind !== "free") return 1;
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

/** Splits `amountCents` across lots in spend order. Expired lots are skipped. */
export function allocateSpend(
  lots: SpendableLot[],
  amountCents: number,
  now: Date,
): SpendAllocation {
  let left = Math.max(0, amountCents);
  const takes: { id: string; cents: number }[] = [];
  const ordered = lots
    .filter(
      (l) => l.remainingCents > 0 && l.expiresAt.getTime() > now.getTime(),
    )
    .sort(compareLotsForSpend);
  for (const lot of ordered) {
    if (left <= 0) break;
    const cents = Math.min(left, lot.remainingCents);
    takes.push({ id: lot.id, cents });
    left -= cents;
  }
  return { takes, overflowCents: left };
}

export type LotCreditingTransaction =
  | "signup_trial"
  | "subscription_grant"
  | "topup"
  | "refund"
  | "admin_adjustment";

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

export function planLotExpiry(periodEnd: Date): Date {
  return new Date(periodEnd.getTime() + PLAN_CREDIT_GRACE_DAYS * DAY_MS);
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
  activeTopUpCents: number;
  latestTopUpAt: Date | null;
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
 * One-time split of a pre-lots balance into lots. Plan credit first (it is
 * tracked exactly), then purchased, gifted and free. Existing credit never
 * loses more than it already had: every legacy lot gets at least
 * `LEGACY_MIN_REMAINING_DAYS` of life.
 */
export function splitLegacyBalance(input: LegacySplitInput): LegacyLotSeed[] {
  const { now } = input;
  const floor = new Date(now.getTime() + LEGACY_MIN_REMAINING_DAYS * DAY_MS);
  const later = (d: Date) => (d.getTime() > floor.getTime() ? d : floor);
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
      expiresAt: later(
        input.planPeriodEnd
          ? planLotExpiry(input.planPeriodEnd)
          : expiryForNewLot("free", now),
      ),
    });
  }

  const purchased = take(input.activeTopUpCents);
  if (purchased > 0) {
    const base = input.latestTopUpAt ?? now;
    seeds.push({
      kind: "purchased",
      cents: purchased,
      expiresAt: later(expiryForNewLot("purchased", base)),
    });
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
      expiresAt: later(expiryForNewLot("free", input.userCreatedAt)),
    });
  }

  if (remaining > 0) {
    seeds.push(
      input.isPaidPlan
        ? {
            kind: "plan",
            cents: remaining,
            expiresAt: later(
              input.planPeriodEnd
                ? planLotExpiry(input.planPeriodEnd)
                : expiryForNewLot("free", now),
            ),
          }
        : {
            kind: "free",
            cents: remaining,
            expiresAt: floor,
          },
    );
  }

  return seeds;
}
