const MAX_LIFECYCLE_ERROR_CHARS = 500;

export const DEFAULT_SESSION_FAILURE_REASON = "Chat run failed";

const SECRET_REDACTION_PATTERNS: readonly [RegExp, string][] = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]"],
  [
    /\b(postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^\s"'<>]+/gi,
    "$1://[REDACTED]",
  ],
  [/\b(sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,})/g, "[REDACTED_KEY]"],
  [
    /\b(gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})/g,
    "[REDACTED_TOKEN]",
  ],
  [/\b(vcp_[A-Za-z0-9_-]{16,})/g, "[REDACTED_TOKEN]"],
  [
    /\b(api[_-]?key|access[_-]?token|secret|password|authorization)\s*[:=]\s*["']?[^\s,;}"']{6,}["']?/gi,
    "$1=[REDACTED]",
  ],
];

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code === 0) {
      continue;
    }
    if (
      (code >= 1 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127
    ) {
      out += " ";
      continue;
    }
    out += input[i];
  }
  return out;
}

function redactSecretsFromReason(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_REDACTION_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Sanitizes, redacts credentials from, and bounds a failure reason before
 * persisting it to `sessions.lifecycle_error`.
 */
export function sanitizeSessionFailureReason(
  reason: string | null | undefined,
): string | null {
  if (typeof reason !== "string") {
    return null;
  }
  const cleaned = redactSecretsFromReason(
    stripControlChars(reason).replace(/\s+/g, " ").trim(),
  );
  if (cleaned.length === 0) {
    return null;
  }
  if (cleaned.length <= MAX_LIFECYCLE_ERROR_CHARS) {
    return cleaned;
  }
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
    const trimmedMessage = error.message?.trim() ?? "";
    const hasSpecificName = Boolean(error.name && error.name !== "Error");
    const raw =
      hasSpecificName &&
      trimmedMessage &&
      !trimmedMessage.startsWith(error.name)
        ? `${error.name}: ${trimmedMessage}`
        : trimmedMessage || (hasSpecificName ? error.name : "");
    const sanitized = sanitizeSessionFailureReason(raw);
    if (sanitized) {
      return sanitized;
    }
  } else if (typeof error === "string") {
    const sanitized = sanitizeSessionFailureReason(error);
    if (sanitized) {
      return sanitized;
    }
  } else if (error && typeof error === "object" && "message" in error) {
    const sanitized = sanitizeSessionFailureReason(
      String((error as { message?: unknown }).message ?? ""),
    );
    if (sanitized) {
      return sanitized;
    }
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

/**
 * When hibernating an already-failed session, omit `lifecycleError` from the
 * hibernation patch rather than writing `null` (or re-writing a stale snapshot
 * value) so the database retains the authoritative failure diagnostic.
 */
export function preserveFailedSessionLifecycleError<
  T extends { lifecycleError?: string | null },
>(hibernationUpdate: T, sessionStatus: string | null | undefined): T {
  if (sessionStatus !== "failed") {
    return hibernationUpdate;
  }
  const { lifecycleError: _omit, ...rest } = hibernationUpdate;
  return rest as T;
}
