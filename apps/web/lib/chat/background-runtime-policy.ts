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

/** Some provider adapters complete via onFinish even when individual UI chunks
 * are omitted. Detect only evidence introduced by this step, never earlier
 * accumulated assistant text or tool results, so metadata-only responses still retry. */
export function observeNewUiStepEvidence(
  previous: readonly unknown[],
  next: readonly unknown[],
): { visibleText: boolean; toolStarted: boolean } {
  const records = (parts: readonly unknown[]) =>
    parts.filter((p): p is Record<string, unknown> =>
      Boolean(p && typeof p === "object"),
    );
  const after = records(next);
  const before = records(previous);
  const text = (parts: Record<string, unknown>[]) =>
    parts
      .filter((p) => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text as string)
      .join("");
  const afterText = text(after);
  const beforeText = text(before);
  const visibleText =
    afterText.trim().length > 0 &&
    afterText !== beforeText &&
    !beforeText.startsWith(afterText);
  const priorTools = new Map(
    before
      .filter((p) => typeof p.toolCallId === "string")
      .map((p) => [p.toolCallId, p.state]),
  );
  const toolStarted = after.some(
    (p) =>
      typeof p.toolCallId === "string" &&
      typeof p.type === "string" &&
      (p.type.startsWith("tool-") || p.type === "dynamic-tool") &&
      (!priorTools.has(p.toolCallId) ||
        priorTools.get(p.toolCallId) !== p.state),
  );
  return { visibleText, toolStarted };
}
