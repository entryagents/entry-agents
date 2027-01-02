type SidebarReceipt = {
  plan: string;
  isAdmin?: boolean;
  expiresAt?: string | null;
  planCreditCents?: number;
  planExpiresAt?: string | null;
  freeCreditCents?: number;
  freeExpiresAt?: string | null;
  giftedCreditCents?: number;
  giftedExpiresAt?: string | null;
};

function parsedExpiry(value: string | null | undefined): number | null {
  const end = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(end) && new Date(end).toISOString() === value
    ? end
    : null;
}

/** Cached account receipts become stale at their own credit-lot boundaries.
 * Admin access can survive the pass, but unused plan credit does not. */
export function sidebarBillingFreshness(
  receipt: SidebarReceipt | undefined,
  now: number,
) {
  if (!receipt) {
    return {
      balanceCurrent: false,
      planCurrent: false,
      nextChangeAt: null,
    };
  }

  const passEnd = parsedExpiry(receipt.expiresAt);
  // Paid entitlement uses the server's strictly-greater-than boundary.
  const passBoundary =
    !receipt.isAdmin && receipt.plan !== "free" && passEnd !== null
      ? passEnd + 1
      : null;
  const planCurrent = passBoundary === null || now < passBoundary;
  // A positive lot without a verified expiry cannot establish current credit.
  // In particular, do not substitute a pass end for its actual plan lot end.
  const creditEnds = [
    [receipt.planCreditCents, receipt.planExpiresAt],
    [receipt.freeCreditCents, receipt.freeExpiresAt],
    [receipt.giftedCreditCents, receipt.giftedExpiresAt],
  ] as const;
  const creditBoundaries = creditEnds
    .filter(([cents]) => typeof cents === "number" && cents > 0)
    .map(([, expiry]) => parsedExpiry(expiry));

  const balanceCurrent =
    planCurrent && creditBoundaries.every((end) => end !== null && now < end);
  const next = Math.min(
    Infinity,
    ...[...creditBoundaries, passBoundary].filter(
      (end): end is number => end !== null && end > now,
    ),
  );
  return {
    balanceCurrent,
    planCurrent,
    nextChangeAt: Number.isFinite(next) ? next : null,
  };
}

export function sidebarBillingDelay(
  nextChangeAt: number | null,
  scheduledAt: number,
): number | null {
  return nextChangeAt === null
    ? null
    : Math.max(1, Math.min(86400000, nextChangeAt - scheduledAt));
}
