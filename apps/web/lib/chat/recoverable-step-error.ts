import { classifyChatError } from "./friendly-error";
import { isApiCallErrorLike, type ApiCallErrorLike } from "./ui-part-guards";

const RECOVERABLE_ERROR_CATEGORIES = new Set([
  "rate_limit",
  "timeout",
  "network",
  "provider_unavailable",
  "no_output",
  "context_overflow",
  "invalid_prompt",
]);

const AUTO_FIXABLE_CATEGORIES = new Set(["context_overflow", "invalid_prompt"]);

const TRANSIENT_SIGNAL_PATTERNS = [
  "429",
  "500",
  "502",
  "503",
  "504",
  "520",
  "521",
  "522",
  "523",
  "524",
  "rate limit",
  "too many requests",
  "bad gateway",
  "service unavailable",
  "gateway timeout",
  "internal server error",
  "temporarily unavailable",
  "fetch failed",
  "econnreset",
  "etimedout",
  "econnrefused",
  "eai_again",
  "enotfound",
  "epipe",
  "socket hang up",
  "broken pipe",
  "overloaded",
  "at capacity",
  "no healthy upstream",
  "stream closed",
  "connection closed",
  "unexpected end of json",
  "terminated",
  "agent stream finished without a response message",
  "no output generated",
  "empty response",
];

const TERMINAL_NON_RECOVERABLE_CATEGORIES = new Set([
  "aborted",
  "durable_step_lost",
  "credit_exhausted",
  "usage_window",
  "blocked",
  "auth",
  "model_unavailable",
  "invalid_request",
]);

/** AI SDK can wrap APICallError in RetryError/cause. Read only documented
 * structured status and retryability, never guess from an arbitrary string. */
export function findProviderApiError(
  error: unknown,
): (Error & ApiCallErrorLike) | undefined {
  const seen = new Set<unknown>();
  const queue = [error];
  while (queue.length && seen.size < 8) {
    const item = queue.shift();
    if (!item || typeof item !== "object" || seen.has(item)) continue;
    seen.add(item);
    if (isApiCallErrorLike(item)) return item;
    const wrapped = item as { cause?: unknown; lastError?: unknown };
    queue.push(wrapped.lastError, wrapped.cause);
  }
  return undefined;
}

const GATEWAY_EXHAUSTED_MESSAGE = "All compatible upstream routes failed.";
const MAX_GATEWAY_ERROR_BODY_CHARS = 32_768;

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The gateway's explicit exhausted-route response is distinguishable from
 * a generic 502. SDK parsers preserve type/message but strip the extra
 * request ID and failure array from data; validate those via a bounded
 * response body and the gateway-owned matching header, without logging it. */
function gatewayExhaustedRequestId(error: unknown): string | undefined {
  const provider = recordOf(error);
  if (
    !provider ||
    provider.name !== "AI_APICallError" ||
    provider.statusCode !== 502 ||
    provider.isRetryable !== true ||
    provider.message !== GATEWAY_EXHAUSTED_MESSAGE
  )
    return undefined;
  const typed = recordOf(recordOf(provider.data)?.error);
  if (
    typed?.type !== "UpstreamError" ||
    typed.message !== GATEWAY_EXHAUSTED_MESSAGE
  )
    return undefined;
  const requestId = recordOf(provider.responseHeaders)?.[
    "x-gateway-request-id"
  ];
  if (
    typeof requestId !== "string" ||
    !/^gw_\d{10,16}_[a-z0-9]{1,20}$/.test(requestId)
  )
    return undefined;
  const body = provider.responseBody;
  if (typeof body !== "string" || body.length > MAX_GATEWAY_ERROR_BODY_CHARS)
    return undefined;
  try {
    const envelope = recordOf(recordOf(JSON.parse(body))?.error);
    if (
      envelope?.type !== "UpstreamError" ||
      envelope.message !== GATEWAY_EXHAUSTED_MESSAGE ||
      envelope.requestId !== requestId ||
      !Array.isArray(envelope.failures) ||
      envelope.failures.length === 0 ||
      envelope.failures.length > 64 ||
      !envelope.failures.every((failure) => typeof failure === "string")
    )
      return undefined;
    return requestId;
  } catch {
    return undefined;
  }
}

/**
 * A full pinned SDK retry exhaustion (3 distinct requests, each with the
 * same verified Gateway all-compatible-routes-exhausted contract) already
 * tried the compatible routes on every SDK attempt. Do not then restart
 * another whole durable recovery storm. Single/mixed errors, raw 502,
 * ordinary 503/429 and context/transport recovery remain unchanged.
 */
function exhaustedDistinctSdkRequestIds(
  error: unknown,
  verify: (error: unknown) => string | undefined,
  strictEnvelope = false,
): readonly string[] | null {
  const seen = new Set<unknown>();
  const queue = [error];
  while (queue.length && seen.size < 8) {
    const value = queue.shift();
    const candidate = recordOf(value);
    if (!candidate || seen.has(value)) continue;
    seen.add(value);
    if (
      candidate.name === "AI_RetryError" &&
      candidate.reason === "maxRetriesExceeded" &&
      Array.isArray(candidate.errors) &&
      candidate.errors.length === 3
    ) {
      // Array.from visits sparse slots; a hole must not attest an attempt.
      const ids = Array.from(candidate.errors, verify);
      if (
        ids.every((id): id is string => id !== undefined) &&
        new Set(ids).size === 3 &&
        (!strictEnvelope || verify(candidate.lastError) === ids[2])
      )
        return ids;
    }
    // A managed circuit attestation must describe the outermost retry
    // exhaustion. Never rescue a mixed/malformed retry with a nested group.
    if (strictEnvelope && candidate.name === "AI_RetryError") return null;
    queue.push(candidate.cause);
    if (!strictEnvelope) queue.push(candidate.lastError);
  }
  return null;
}

export function exhaustedGatewaySdkRequestIds(
  error: unknown,
): readonly string[] | null {
  return exhaustedDistinctSdkRequestIds(error, gatewayExhaustedRequestId);
}

/** Require the operator-configured managed Gateway origin and exact known
 * text API endpoint, not an arbitrary per-call provider with lookalike JSON.
 * The SDK has already observed its bounded retry window before this terminal
 * decision; ordinary or mixed failures retain the existing recovery path.
 */
export function exhaustedManagedGatewayCircuitRequestIds(
  error: unknown,
  managedBaseURL: string | undefined,
  modelId: string,
): readonly string[] | null {
  if (!managedBaseURL || !modelId || modelId.length > 256) return null;
  let base: URL;
  try {
    base = new URL(managedBaseURL);
  } catch {
    return null;
  }
  if (
    base.protocol !== "https:" ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    return null;
  const prefix = base.pathname.replace(/\/$/, "");
  const allowedPaths = new Set(
    ["/responses", "/chat/completions", "/messages"].map(
      (suffix) => prefix + suffix,
    ),
  );
  const message = `All routes for ${modelId} are temporarily unavailable: circuit breaker open after repeated upstream failures.`;
  return exhaustedDistinctSdkRequestIds(
    error,
    (value) => {
      const provider = recordOf(value);
      if (
        !provider ||
        provider.name !== "AI_APICallError" ||
        provider.statusCode !== 503 ||
        provider.isRetryable !== true ||
        provider.message !== message ||
        typeof provider.url !== "string"
      )
        return undefined;
      try {
        const url = new URL(provider.url);
        if (
          url.origin !== base.origin ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          !allowedPaths.has(url.pathname)
        )
          return undefined;
      } catch {
        return undefined;
      }
      const typed = recordOf(recordOf(provider.data)?.error);
      if (
        typed?.type !== "ServiceUnavailableError" ||
        typed.message !== message
      )
        return undefined;
      const headers = recordOf(provider.responseHeaders);
      const requestId = headers?.["x-gateway-request-id"];
      // The existing Gateway contract emits the exact 30-second cooldown.
      // Other versions/headers are deliberately left on ordinary recovery.
      if (
        headers?.["retry-after"] !== "30" ||
        headers["retry-after-ms"] !== undefined ||
        typeof requestId !== "string" ||
        !/^gw_\d{10,16}_[a-z0-9]{1,20}$/.test(requestId)
      )
        return undefined;
      const body = provider.responseBody;
      if (
        typeof body !== "string" ||
        body.length > MAX_GATEWAY_ERROR_BODY_CHARS
      )
        return undefined;
      try {
        const envelope = recordOf(recordOf(JSON.parse(body))?.error);
        if (
          envelope?.type !== "ServiceUnavailableError" ||
          envelope.message !== message ||
          envelope.requestId !== requestId ||
          !Array.isArray(envelope.failures) ||
          envelope.failures.length > 64 ||
          !envelope.failures.every((failure) => typeof failure === "string")
        )
          return undefined;
        return requestId;
      } catch {
        return undefined;
      }
    },
    true,
  );
}

export function exhaustedGatewaySdkRetries(error: unknown): boolean {
  return exhaustedGatewaySdkRequestIds(error) !== null;
}

/** A known rejected model/credential/schema cannot be repaired by repeatedly
 * sending the same request. Context overflow alone has real compaction recovery. */
export function isTerminalProviderApiError(error: unknown): boolean {
  if (exhaustedGatewaySdkRetries(error)) return true;
  const provider = findProviderApiError(error);
  if (!provider) return false;
  const status = provider.statusCode;
  if (status === 400 && classifyChatError(provider) === "context_overflow")
    return false;
  return (
    provider.isRetryable === false ||
    status === 400 ||
    status === 401 ||
    status === 402 ||
    status === 403 ||
    status === 404 ||
    status === 422 ||
    status === 451
  );
}

/**
 * Determines whether a failed agent step should be retried at the workflow
 * level using a durable `sleep()` rather than immediately failing the turn.
 */
export function isRecoverableStepError(error: unknown): boolean {
  if (!error || isTerminalProviderApiError(error)) return false;

  if (error instanceof Error) {
    if (error.name === "AbortError" || error.name === "FatalError") {
      return false;
    }
  }

  const category = classifyChatError(error);
  // A lost durable outcome may follow an external side effect. This holds
  // even when SDK serialization strips the original FatalError class.
  if (category === "durable_step_lost") return false;
  if (AUTO_FIXABLE_CATEGORIES.has(category)) {
    return true;
  }

  if (error instanceof Error) {
    const isRetryableFlag = (error as { isRetryable?: unknown }).isRetryable;
    if (isRetryableFlag === false) {
      return false;
    }
  }

  if (RECOVERABLE_ERROR_CATEGORIES.has(category)) {
    return true;
  }

  const message =
    error instanceof Error
      ? `${error.name} ${error.message}`.toLowerCase()
      : String(error).toLowerCase();

  return TRANSIENT_SIGNAL_PATTERNS.some((pattern) => message.includes(pattern));
}

/**
 * Broader workflow-level recovery check for active chats: automatically recovers
 * in seconds from ANY error (transient upstream drops, 429/5xx, quota on one
 * pool key, tool/sandbox hiccups, stream interruptions, empty output, context
 * overflow, invalid prompt, or unknown provider errors) EXCEPT explicit user
 * aborts, hard billing/window exhaustion, content policy refusals, or missing/
 * archived sessions.
 */
export function isWorkflowStepAutoRecoverable(error: unknown): boolean {
  if (!error || isTerminalProviderApiError(error)) return false;

  // A Workflow FatalError is already an explicit non-retryable boundary,
  // including when a tool may have executed before its stream failed.
  if (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "FatalError")
  ) {
    return false;
  }

  const category = classifyChatError(error);
  if (TERMINAL_NON_RECOVERABLE_CATEGORIES.has(category)) {
    return false;
  }

  const message =
    error instanceof Error
      ? `${error.name} ${error.message}`.toLowerCase()
      : String(error).toLowerCase();

  if (
    (message.includes("invalid_request_error") ||
      hasInvalidRequestErrorType(error)) &&
    !AUTO_FIXABLE_CATEGORIES.has(category)
  ) {
    return false;
  }

  return true;
}

function hasInvalidRequestErrorType(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 2) return false;
  const record = error as {
    data?: unknown;
    cause?: unknown;
  };
  if (record.data && typeof record.data === "object") {
    const inner = (record.data as { error?: unknown }).error;
    if (
      inner &&
      typeof inner === "object" &&
      (inner as { type?: unknown }).type === "invalid_request_error"
    ) {
      return true;
    }
  }
  if (record.cause) {
    return hasInvalidRequestErrorType(record.cause, depth + 1);
  }
  return false;
}

export const WORKFLOW_STEP_RECOVERY_BACKOFF_SECONDS = [
  1, 3, 5, 8, 13, 21, 30, 45,
] as const;

/**
 * Retry recoveries are bounded by the cumulative delivery budget below (48
 * deliveries) rather than this cap alone; the cap is a safety bound. The
 * budget gate prices each recovery realistically (see
 * WORKFLOW_RETRY_DELIVERIES_PER_RECOVERY) so the workflow can never exhaust
 * Vercel Workflow's `MAX_DELIVERIES_EXCEEDED` ceiling, even across several
 * separated storms.
 */
export const MAX_CONSECUTIVE_STEP_RECOVERIES = 8;

/** A valid provider request that produces no output is cheap to diagnose.
 * Allow two explicit retries on the chosen model, not nested transport
 * retries or repeated durable-step replay of the same empty response. */
export const MAX_NO_OUTPUT_RETRIES_PER_SEGMENT = 2;

export const MAX_WORKFLOW_QUEUE_DELIVERIES = 48;

/**
 * Queue-consuming operations per retry recovery in chat.ts:
 * 1. pre-sleep cancellation check
 * 2. sleeping status write
 * 3. backoff sleep
 * 4. post-sleep cancellation check
 * 5. running status write (before the retried step)
 * 6. the retried step itself
 * (context_overflow recoveries additionally compact; callers pass the higher
 * WORKFLOW_COMPACTION_RETRY_DELIVERIES via `upcomingRecoveryDeliveries`.)
 */
export const WORKFLOW_RETRY_DELIVERIES_PER_RECOVERY = 6;

/** Per-recovery cost on the context_overflow (compaction) path: 6 + compact. */
export const WORKFLOW_COMPACTION_RETRY_DELIVERIES = 7;

/**
 * Deliveries reserved for non-retry turn work: turn bootstrap, the
 * runAgentStep invocations of a normal multi-step turn plus its tool/persist/
 * compact steps, and the terminal chain (reconcile, clearActiveStream,
 * releaseUserBillingTurn, kickSandboxLifecycle, finalize/pr-review, usage,
 * post-turn plugins). A realistic multi-step turn already spends well over 10
 * deliveries before any retry, so the reserve is set to 22 to keep the
 * cumulative cap honest and leave headroom on the compaction path; the
 * affordable recovery count is derived from it.
 */
export const WORKFLOW_DELIVERY_BASELINE = 22;

/**
 * Pure budget gate used before scheduling another retry recovery. Enforces
 * both the per-storm ceiling and the cumulative delivery budget across the
 * whole workflow run (so several separated recovery windows cannot exceed it).
 */
export function canScheduleRetryRecovery(params: {
  consecutiveRecoveries: number;
  retryDeliveriesUsed: number;
  /** Cost of the upcoming recovery (defaults to the normal 6-step path). */
  upcomingRecoveryDeliveries?: number;
  maxConsecutive?: number;
  maxWorkflowDeliveries?: number;
  baselineDeliveries?: number;
  errorCategory?: ReturnType<typeof classifyChatError>;
  noOutputRetriesUsed?: number;
}): boolean {
  // A missing outcome is a semantic replay barrier, not a budget limit.
  if (params.errorCategory === "durable_step_lost") return false;
  const maxConsecutive =
    params.maxConsecutive ?? MAX_CONSECUTIVE_STEP_RECOVERIES;
  const maxDeliveries =
    params.maxWorkflowDeliveries ?? MAX_WORKFLOW_QUEUE_DELIVERIES;
  const baseline = params.baselineDeliveries ?? WORKFLOW_DELIVERY_BASELINE;
  if (params.consecutiveRecoveries >= maxConsecutive) return false;
  if (
    params.errorCategory === "no_output" &&
    (params.noOutputRetriesUsed ?? 0) >= MAX_NO_OUTPUT_RETRIES_PER_SEGMENT
  )
    return false;
  const upcoming = Math.max(
    1,
    params.upcomingRecoveryDeliveries ?? WORKFLOW_RETRY_DELIVERIES_PER_RECOVERY,
  );
  const projected = baseline + params.retryDeliveriesUsed + upcoming;
  return projected <= maxDeliveries;
}

/** Should the terminal finally block retry the session-status reconcile? */
export function decideTerminalReconcileNeeded(params: {
  reconciled: boolean;
  failed: boolean;
}): boolean {
  return !params.reconciled || params.failed;
}

/** Should the terminal finally block write/update the telemetry row? */
export function decideTerminalTelemetryNeeded(params: {
  telemetryPersisted: boolean;
  failed: boolean;
}): boolean {
  return !params.telemetryPersisted || params.failed;
}
