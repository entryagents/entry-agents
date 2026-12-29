/** A billing receipt may race a new pass or debit. Do not invent a breakdown or
 * show a combined total if its recorded balance and active lots disagree. */
export function hasMatchingCreditBreakdown(receipt: {
  creditBalanceCents: number;
  planCreditCents?: number;
  freeCreditCents?: number;
  giftedCreditCents?: number;
  topUpBalanceCents?: number;
}): boolean {
  if (!Number.isSafeInteger(receipt.creditBalanceCents)) return false;
  const values = [
    receipt.planCreditCents,
    receipt.freeCreditCents,
    receipt.giftedCreditCents,
    receipt.topUpBalanceCents,
  ];
  return (
    values.every(
      (value) =>
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
    ) &&
    values.reduce<number>((sum, value) => sum + (value ?? 0), 0) ===
      Math.max(0, receipt.creditBalanceCents)
  );
}

/** Debt is not available credit; a new grant or purchased top-up pays it first. */
export function outstandingCreditCents(balanceCents: number): number {
  return Number.isSafeInteger(balanceCents) ? Math.max(0, -balanceCents) : 0;
}
