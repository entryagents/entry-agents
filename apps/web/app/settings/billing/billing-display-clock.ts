import { currentReportingMonth } from "@/lib/billing/monthly-report-period";

type PassReceipt = {
  plan: string;
  isAdmin?: boolean;
  expiresAt?: string | null;
};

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

/** Wake once at the next pass/month boundary; bounded for long-lived tabs. */
export function nextBillingBoundaryDelay(
  receipt: PassReceipt | undefined,
  now: number,
) {
  const { end } = currentReportingMonth(new Date(now));
  const expires =
    receipt?.plan !== "free" && receipt?.expiresAt
      ? Date.parse(receipt.expiresAt)
      : NaN;
  const untilExpiry =
    Number.isFinite(expires) && expires >= now ? expires - now + 1 : Infinity;
  return Math.min(86400000, Math.max(1, end.getTime() - now), untilExpiry);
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
