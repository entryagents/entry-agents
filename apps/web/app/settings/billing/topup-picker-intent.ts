/** Amounts offered by the existing top-up picker, not checkout authorization. */
export const BILLING_TOPUP_AMOUNTS_CENTS = [500, 1000, 2500, 5000] as const;

/** The link only requests opening options. Never infer or dispatch a payment. */
export function readTopupPickerIntent(
  params: Pick<URLSearchParams, "getAll">,
): number | null {
  const values = params.getAll("topup");
  if (values.length !== 1) return null;
  return (
    BILLING_TOPUP_AMOUNTS_CENTS.find(
      (amount) => String(amount) === values[0],
    ) ?? null
  );
}
