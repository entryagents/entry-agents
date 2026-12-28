/**
 * A pass/legacy subscription period is independent of a scheduled payment.
 * Never fall back to billingCycleAnchor or the current deployment's payment mode:
 * neither proves an account's next charge or even its explicit period end.
 */
export function recordedPeriodEndAt(
  value: Date | string | null | undefined,
): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
