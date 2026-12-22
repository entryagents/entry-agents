const MAX_LIFECYCLE_ERROR_CHARS = 500;

export const DEFAULT_SESSION_FAILURE_REASON = "Chat run failed";

/**
 * Best-effort defensive redaction only -- it is a denylist of common
 * credential shapes, not a guarantee. New providers can always introduce a
 * format that is not listed here, so never rely on it as the sole control
 * when persisting arbitrary third-party error text.
 */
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
  // AWS access key ids and secret keys.
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [
    /\b(aws_secret_access_key|aws_access_key_id)\s*[:=]\s*["']?[A-Za-z0-9/+=]{16,}["']?/gi,
    "$1=[REDACTED]",
  ],
  // Slack bot/user/app tokens.
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "[REDACTED_SLACK_TOKEN]"],
  // Unprefixed JWTs (header.payload.signature, base64url segments).
  [
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    "[REDACTED_JWT]",
  ],
  // Query-string style secrets (?token=..., &api_key=...).
  [
    /([?&](?:token|api[_-]?key|access[_-]?token|secret|password|signature)=)[^&\s"']+/gi,
    "$1[REDACTED]",
  ],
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
    // A timeout-named error with no message maps to the canonical timeout
    // reason instead of the bare name, so the user sees what actually happened.
    if (/timeout|timed out|etimedout/i.test(error.name) && !trimmedMessage) {
      return "Workflow run timed out";
    }
    const raw =
      hasSpecificName &&
      trimmedMessage &&
      !trimmedMessage.startsWith(error.name)
        ? `${error.name}: ${trimmedMessage}`
        : trimmedMessage || (hasSpecificName ? error.name : "");
    const sanitized = sanitizeSessionFailureReason(raw);
    // A bare `Error` with an empty (or control-chars-only) message must fall
    // through to the timeout/default branches instead of recording "Error".
    if (sanitized && (hasSpecificName || trimmedMessage)) {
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

  // The runtime can surface a timeout as status "failed" with an empty error,
  // so also detect it from the error itself instead of only the status string.
  if (
    workflowStatus === "timed_out" ||
    (error instanceof Error &&
      /timeout|timed out|etimedout/i.test(`${error.name} ${error.message}`))
  ) {
    return "Workflow run timed out";
  }

  return DEFAULT_SESSION_FAILURE_REASON;
}

export interface SessionStatusReconcilePatch {
  status: "completed" | "failed";
  /** Only present for "failed": a completed reconcile leaves the value alone. */
  lifecycleError?: string;
  updatedAt: Date;
}

/**
 * Builds the atomic DB patch for `reconcileSessionStatus`.
 * - `"failed"` sets a non-empty `lifecycleError` (falling back to
 *   `DEFAULT_SESSION_FAILURE_REASON`) when no reason was supplied. The caller
 *   applies it with SQL COALESCE so an already-recorded specific reason is
 *   never overwritten by the generic default.
 * - `"completed"` only changes the status: `lifecycleError` may belong to the
 *   sandbox lifecycle evaluator and is not this path's to clear. Callers that
 *   intentionally resume/complete a previously failed chat should clear the
 *   stale chat failure reason through the lifecycle update path.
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
    updatedAt: now,
  };
}
