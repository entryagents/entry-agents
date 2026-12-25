export type VerificationResult =
  | { phase: "loading" }
  | { phase: "error"; message: string; retryable: boolean }
  | { phase: "pending"; status: string }
  | { phase: "failed"; status: string }
  | {
      phase: "success";
      kind: string;
      amountCents: number | null;
      creditBalanceCents: number | null;
      plan: string | null;
    };

const terminalUnsuccessful = new Set([
  "cancelled",
  "canceled",
  "expired",
  "failed",
  "declined",
  "incomplete",
  "refunded",
  "partially_refunded",
  "auto_refunded",
]);

/** The checkout session, not individual retryable attempts, determines
 * its terminal state. Unknown statuses never grant access or invite repayment. */
export function parseVerificationResponse(
  httpStatus: number,
  value: unknown,
): VerificationResult {
  if (httpStatus === 401)
    return {
      phase: "error",
      message:
        "Sign in to the account that started this checkout, then check again.",
      retryable: false,
    };
  if (httpStatus === 403 || httpStatus === 400 || httpStatus === 404)
    return {
      phase: "error",
      message: "This checkout could not be verified for your account.",
      retryable: false,
    };
  if (
    httpStatus < 200 ||
    httpStatus >= 300 ||
    !value ||
    typeof value !== "object"
  )
    return {
      phase: "error",
      message: "Payment verification is temporarily unavailable.",
      retryable: true,
    };
  const data = value as Record<string, unknown>;
  const status =
    typeof data.status === "string" ? data.status.toLowerCase() : "unknown";
  // /verify returns success only after the ledger commits or confirms its idempotency marker.
  if (status === "success" && data.credited === true) {
    return {
      phase: "success",
      kind: typeof data.kind === "string" ? data.kind : "topup",
      amountCents:
        typeof data.amountCents === "number" &&
        Number.isFinite(data.amountCents)
          ? data.amountCents
          : null,
      creditBalanceCents:
        typeof data.creditBalanceCents === "number" &&
        Number.isFinite(data.creditBalanceCents)
          ? data.creditBalanceCents
          : null,
      plan: typeof data.plan === "string" ? data.plan : null,
    };
  }
  if (terminalUnsuccessful.has(status)) return { phase: "failed", status };
  return { phase: "pending", status };
}

export const RECHECK_DELAYS_MS = [2_000, 4_000, 8_000, 15_000] as const;

export function shouldAutomaticallyRecheck(
  result: VerificationResult,
): boolean {
  return (
    result.phase === "pending" || (result.phase === "error" && result.retryable)
  );
}

/** Caller owns cancellation, timer cleanup and the per-request timeout. */
export async function verifyWithBoundedRechecks({
  check,
  wait,
  publish,
  signal,
}: {
  check: () => Promise<VerificationResult>;
  wait: (ms: number) => Promise<void>;
  publish: (result: VerificationResult) => void;
  signal: AbortSignal;
}): Promise<void> {
  for (let attempt = 0; !signal.aborted; attempt++) {
    const result = await check();
    if (signal.aborted) return;
    publish(result);
    const delay = RECHECK_DELAYS_MS[attempt];
    if (!shouldAutomaticallyRecheck(result) || delay === undefined) return;
    await wait(delay);
  }
}
