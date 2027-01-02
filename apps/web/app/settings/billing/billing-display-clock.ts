import { currentReportingMonth } from "@/lib/billing/monthly-report-period";

type PassReceipt = {
  plan: string;
  isAdmin?: boolean;
  expiresAt?: string | null;
  freeCreditCents?: number;
  freeExpiresAt?: string | null;
  giftedCreditCents?: number;
  giftedExpiresAt?: string | null;
};

function expiringCreditDates(receipt: PassReceipt | undefined) {
  return [
    {
      kind: "free",
      cents: receipt?.freeCreditCents,
      expiresAt: receipt?.freeExpiresAt,
    },
    {
      kind: "gifted",
      cents: receipt?.giftedCreditCents,
      expiresAt: receipt?.giftedExpiresAt,
    },
  ].flatMap(({ kind, cents, expiresAt }) => {
    const end = expiresAt ? Date.parse(expiresAt) : NaN;
    return typeof cents === "number" && cents > 0 && Number.isFinite(end)
      ? [{ kind, end }]
      : [];
  });
}

/** A positive cached lot at its expiry cannot verify the available balance.
 * The server expires lots at <= now, even for permanent Free and admin plans.
 * The key changes when another lot expires, without a refresh loop on the
 * same stale receipt. This does not estimate how much of the lot is due. */
export function expiredCreditReceiptKey(
  receipt: PassReceipt | undefined,
  now: number,
): string | null {
  const due = expiringCreditDates(receipt)
    .filter(({ end }) => end <= now)
    .map(({ kind, end }) => `${kind}:${end}`);
  return due.length ? due.join(",") : null;
}

export function needsExpiredPassRefresh(
  receipt: PassReceipt | undefined,
  now: number,
) {
  if (
    !receipt ||
    receipt.plan === "free" ||
    receipt.isAdmin ||
    !receipt.expiresAt
  )
    return false;
  const expires = Date.parse(receipt.expiresAt);
  // Match server entitlement expiry exactly: strictly greater than the end.
  return Number.isFinite(expires) && now > expires;
}

/** Wake once at the next pass, lot, or month boundary; bounded for long-lived tabs. */
export function nextBillingBoundaryDelay(
  receipt: PassReceipt | undefined,
  now: number,
  scheduledAt = now,
) {
  const { end } = currentReportingMonth(new Date(now));
  const expires =
    receipt?.plan !== "free" && receipt?.expiresAt
      ? Date.parse(receipt.expiresAt)
      : NaN;
  const untilExpiry =
    Number.isFinite(expires) && expires >= now ? expires - now + 1 : Infinity;
  const untilCreditExpiry = Math.min(
    Infinity,
    ...expiringCreditDates(receipt)
      .filter(({ end }) => end > now)
      .map(({ end }) => end - now),
  );
  const delay = Math.min(
    86400000,
    Math.max(1, end.getTime() - now),
    untilExpiry,
    untilCreditExpiry,
  );
  // Effects may install this timeout after the render's boundary crossed.
  // Do not discard an already-crossed boundary until a fresh render observes it.
  return Math.max(1, delay - Math.max(0, scheduledAt - now));
}

export function isCurrentMonthlyReceipt(
  report: { userId: string; start: string; end: string } | undefined,
  userId: string | undefined,
  now: number,
) {
  if (!report || !userId || report.userId !== userId) return false;
  const { start, end } = currentReportingMonth(new Date(now));
  return (
    report.start === start.toISOString() && report.end === end.toISOString()
  );
}
