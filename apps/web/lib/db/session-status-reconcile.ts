const MAX_LIFECYCLE_ERROR_CHARS = 500;

export const DEFAULT_SESSION_FAILURE_REASON = "Chat run failed";

/**
 * Sanitizes and bounds a failure reason before persisting it to
 * `sessions.lifecycle_error`. Strips NUL bytes and control characters,
 * collapses whitespace, and caps length to 500 characters.
 */
export function sanitizeSessionFailureReason(
  reason: string | null | undefined,
): string | null {
  if (typeof reason !== "string") return null;
  const cleaned = reason
    .replace(/\u0000/g, "")
    .replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) return null;
  if (cleaned.length <= MAX_LIFECYCLE_ERROR_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_LIFECYCLE_ERROR_CHARS - 1)}…`;
}

/**
 * Extracts a concise, diagnostic failure reason from a workflow error or status
 * so sessions marked `status = "failed"` always record why they failed.
 */
export function extractSessionFailureReason(
  error: unknown,
  workflowStatus?: string | null,
): string {
  if (error instanceof Error) {
    const raw =
      error.name &&
      error.name !== "Error" &&
      error.message &&
      !error.message.startsWith(error.name)
        ? `${error.name}: ${error.message}`
        : error.message || error.name;
    const sanitized = sanitizeSessionFailureReason(raw);
    if (sanitized) return sanitized;
  } else if (typeof error === "string") {
    const sanitized = sanitizeSessionFailureReason(error);
    if (sanitized) return sanitized;
  } else if (error && typeof error === "object" && "message" in error) {
    const sanitized = sanitizeSessionFailureReason(
      String((error as { message?: unknown }).message ?? ""),
    );
    if (sanitized) return sanitized;
  }

  if (workflowStatus === "timed_out") {
    return "Workflow run timed out";
  }

  return DEFAULT_SESSION_FAILURE_REASON;
}

export interface SessionStatusReconcilePatch {
  status: "completed" | "failed";
  lifecycleError: string | null;
  updatedAt: Date;
}

/**
 * Builds the atomic DB patch for `reconcileSessionStatus`.
 * - `"failed"` ALWAYS sets a non-empty `lifecycleError` (falling back to
 *   `DEFAULT_SESSION_FAILURE_REASON`) so failed sessions never appear in
 *   telemetry with `lifecycle_error = NULL`.
 * - `"completed"` clears any prior `lifecycleError`.
 */
export function buildSessionStatusReconcilePatch(
  status: "completed" | "failed",
  failureReason?: string | null,
  now: Date = new Date(),
): SessionStatusReconcilePatch {
  if (status === "failed") {
    return {
      status: "failed",
      lifecycleError:
        sanitizeSessionFailureReason(failureReason) ??
        DEFAULT_SESSION_FAILURE_REASON,
      updatedAt: now,
    };
  }

  return {
    status: "completed",
    lifecycleError: null,
    updatedAt: now,
  };
}
