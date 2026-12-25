/** Server-verified entitlement from model-runtime bootstrap. Transient
 * monitoring errors never downgrade a known admin to a free account. */
export function shouldMonitorPlanLimits(enforceCreditBlock: boolean): boolean {
  return enforceCreditBlock;
}
export function shouldApplyPlanWindows(isAdmin: boolean): boolean {
  return !isAdmin;
}
export type MonitorStopReason =
  | "cancelled"
  | "superseded"
  | "credit"
  | "window"
  | "free_gate";
export function getBillingMonitorStopReason(input: {
  enforceCreditBlock: boolean;
  creditBalanceCents?: number;
  freeGateEnabled?: boolean;
  exceededWindow?: boolean;
  purchasedCreditCents?: number;
}): MonitorStopReason | null {
  if (!shouldMonitorPlanLimits(input.enforceCreditBlock)) return null;
  if (input.freeGateEnabled === false) return "free_gate";
  if (input.creditBalanceCents !== undefined && input.creditBalanceCents <= 0)
    return "credit";
  if (
    input.exceededWindow &&
    input.purchasedCreditCents !== undefined &&
    input.purchasedCreditCents <= 0
  )
    return "window";
  return null;
}
export function classifyProviderAbort(input: {
  controllerAborted: boolean;
  errorAbortLike: boolean;
  verifiedCancelled: boolean;
}): "stop" | "provider_interruption" | "other" {
  if (
    input.controllerAborted ||
    (input.errorAbortLike && input.verifiedCancelled)
  )
    return "stop";
  return input.errorAbortLike ? "provider_interruption" : "other";
}

/** A reasoning-only/empty stream can be retried; never replay a step that
 * may already have run a tool or emitted user-visible text. */
export function canRetryInterruptedStep(input: {
  visibleText: boolean;
  toolStarted: boolean;
}): boolean {
  return !input.visibleText && !input.toolStarted;
}
