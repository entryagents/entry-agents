/** Merchant references and provider checkout IDs may appear on different
 * deliveries of the same one-time payment. Keep compatibility with historic
 * collection.succeeded:<reference-or-checkout> keys without merging distinct
 * installments of legacy subscriptions that reuse their original checkout. */
export function buildChargeEventKeys(input: {
  reference: string;
  checkoutId?: string | null;
  metadataKind: string | null;
}): string[] {
  const primary = `collection.succeeded:${input.reference}`;
  if (
    (input.metadataKind === "topup" || input.metadataKind === "plan_pass") &&
    typeof input.checkoutId === "string" &&
    input.checkoutId.trim() &&
    input.checkoutId !== input.reference
  ) {
    return [primary, `collection.succeeded:${input.checkoutId}`];
  }
  return [primary];
}

export function isConfirmedPaidCheckout(input: {
  status: string;
  paymentStatus?: string | null;
  chargeStatus?: string | null;
}): boolean {
  if (
    input.status !== "completed" ||
    input.paymentStatus?.toLowerCase() !== "paid"
  )
    return false;
  // Accepted can mean an underpayment; the fixed-price credit grant
  // requires a full payment. A contradictory/refunded charge is not
  // eligible. A checkout response need not embed the optional charge.
  const chargeStatus = input.chargeStatus?.toLowerCase();
  return (
    !chargeStatus || chargeStatus === "succeeded" || chargeStatus === "overpaid"
  );
}

export function pickChargeReference(input: {
  reference?: string | null;
  checkoutId?: string | null;
  invoiceId?: string | null;
  chargeId?: string | null;
  eventId?: string | null;
  metadataKind: string | null;
}): string | null {
  const present = (v: unknown): v is string =>
    typeof v === "string" && v.trim().length > 0;
  if (present(input.reference)) return input.reference;
  if (present(input.checkoutId)) return input.checkoutId;
  // No way to reconcile a one-time grant under an unrelated charge/event
  // ID with the browser's checkout reference. Wait for authoritative IDs.
  if (input.metadataKind === "topup" || input.metadataKind === "plan_pass")
    return null;
  if (present(input.invoiceId)) return input.invoiceId;
  if (present(input.chargeId)) return input.chargeId;
  return present(input.eventId) ? `evt_${input.eventId}` : null;
}
