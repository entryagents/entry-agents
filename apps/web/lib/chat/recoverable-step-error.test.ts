import { describe, expect, it } from "bun:test";
import { resolveTerminalTelemetryRetryStopCause } from "../../app/workflows/workflow-telemetry-tracker";
import {
  exhaustedGatewaySdkRetries,
  exhaustedManagedGatewayCircuitRequestIds,
  findProviderApiError,
  isRecoverableStepError,
  isTerminalProviderApiError,
  isWorkflowStepAutoRecoverable,
  WORKFLOW_STEP_RECOVERY_BACKOFF_SECONDS,
} from "./recoverable-step-error";

describe("isRecoverableStepError", () => {
  it("never replays a lost durable step, including a deserialized generic error", () => {
    const raw =
      'Step "runAgentStep" exceeded max retries (0 retries): attempt 1 started and never recorded a result. The invocation could have hit its timeout or was stopped. Connection closed.';
    for (const error of [
      raw,
      new Error(raw),
      new Error("outer", { cause: new Error(raw) }),
    ]) {
      expect(isRecoverableStepError(error)).toBe(false);
      expect(isWorkflowStepAutoRecoverable(error)).toBe(false);
    }
    const sanitized =
      "The run was interrupted before its last step could be confirmed. Review saved progress before continuing.";
    expect(isRecoverableStepError(sanitized)).toBe(false);
    expect(isWorkflowStepAutoRecoverable(new Error(sanitized))).toBe(false);
    expect(isRecoverableStepError({ message: sanitized })).toBe(false);
    expect(
      isWorkflowStepAutoRecoverable({ cause: { message: sanitized } }),
    ).toBe(false);
  });
  it("returns true for transient network and gateway errors", () => {
    expect(isRecoverableStepError(new Error("fetch failed"))).toBe(true);
    expect(isRecoverableStepError(new Error("502 Bad Gateway"))).toBe(true);
    expect(isRecoverableStepError(new Error("429 Too Many Requests"))).toBe(
      true,
    );
    expect(isRecoverableStepError(new Error("socket hang up"))).toBe(true);
    expect(
      isRecoverableStepError(new Error("The model returned no output")),
    ).toBe(true);
    expect(
      isRecoverableStepError(
        new Error("Agent stream finished without a response message"),
      ),
    ).toBe(true);
  });

  it("returns true for auto-fixable context_overflow and invalid_prompt errors even when isRetryable is false", () => {
    const contextErr = Object.assign(new Error("prompt is too long"), {
      isRetryable: false,
    });
    expect(isRecoverableStepError(contextErr)).toBe(true);

    const danglingToolErr = Object.assign(
      new Error("AI_MissingToolResultsError: missing tool results"),
      { isRetryable: false },
    );
    expect(isRecoverableStepError(danglingToolErr)).toBe(true);
  });

  it("returns false for aborts, FatalError, and non-retryable errors", () => {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    expect(isRecoverableStepError(abortErr)).toBe(false);

    const fatalErr = new Error("Fatal failure");
    fatalErr.name = "FatalError";
    expect(isRecoverableStepError(fatalErr)).toBe(false);

    const nonRetryable = Object.assign(new Error("Invalid parameter"), {
      isRetryable: false,
    });
    expect(isRecoverableStepError(nonRetryable)).toBe(false);
  });

  it("returns false for deterministic auth/billing/validation errors", () => {
    expect(
      isRecoverableStepError(new Error("Your account has run out of credits")),
    ).toBe(false);
    expect(
      isRecoverableStepError(
        new Error("invalid_request_error: bad parameter value"),
      ),
    ).toBe(false);
  });
});

describe("permanent provider error contract", () => {
  for (const statusCode of [400, 401, 402, 403, 404, 422, 451]) {
    it(`does not retry HTTP ${statusCode} or a wrapped no-output error`, () => {
      const original = Object.assign(new Error("Rejected"), {
        name: "AI_APICallError",
        statusCode,
        isRetryable: false,
      });
      const wrapped = new Error("No output generated", { cause: original });
      expect(findProviderApiError(wrapped)).toBe(original);
      expect(isTerminalProviderApiError(wrapped)).toBe(true);
      expect(isRecoverableStepError(wrapped)).toBe(false);
      expect(isWorkflowStepAutoRecoverable(wrapped)).toBe(false);
    });
  }
  it("keeps actual context overflow repairable but does not retry arbitrary invalid schema", () => {
    const error = Object.assign(new Error("prompt is too long"), {
      name: "AI_APICallError",
      statusCode: 400,
      isRetryable: false,
    });
    expect(isTerminalProviderApiError(error)).toBe(false);
    expect(isWorkflowStepAutoRecoverable(error)).toBe(true);
    const schema = Object.assign(
      new Error("invalid_request_error: messages do not match"),
      { name: "AI_APICallError", statusCode: 400, isRetryable: false },
    );
    expect(isTerminalProviderApiError(schema)).toBe(true);
    expect(isWorkflowStepAutoRecoverable(schema)).toBe(false);
  });
});

describe("verified Gateway exhausted SDK retry envelope", () => {
  const message = "All compatible upstream routes failed.";
  function apiError(i: number, patch: Record<string, unknown> = {}) {
    const requestId = `gw_1798384211787_${i.toString(36).padStart(6, "0")}`;
    return Object.assign(new Error(message), {
      name: "AI_APICallError",
      statusCode: 502,
      isRetryable: true,
      data: { error: { type: "UpstreamError", message } },
      responseHeaders: { "x-gateway-request-id": requestId },
      responseBody: JSON.stringify({
        error: {
          type: "UpstreamError",
          message,
          requestId,
          failures: ["fixture: Upstream 503: unavailable"],
        },
      }),
      ...patch,
    });
  }
  function envelope(errors = [apiError(1), apiError(2), apiError(3)]) {
    return Object.assign(new Error("Failed after 3 attempts"), {
      name: "AI_RetryError",
      reason: "maxRetriesExceeded",
      errors,
      lastError: errors.at(-1),
    });
  }
  it("does not schedule another storm after 3 distinct verified gateway requests", () => {
    const wrapped = new Error("workflow wrapper", { cause: envelope() });
    expect(exhaustedGatewaySdkRetries(wrapped)).toBe(true);
    expect(isTerminalProviderApiError(wrapped)).toBe(true);
    expect(isRecoverableStepError(wrapped)).toBe(false);
    expect(isWorkflowStepAutoRecoverable(wrapped)).toBe(false);
  });
  it("isolates the raw gateway predicate from ordinary terminal provider status", () => {
    const terminal = Object.assign(new Error("Provider unavailable"), {
      name: "AI_APICallError",
      statusCode: 404,
      isRetryable: false,
    });
    const mixed = Object.assign(
      envelope([apiError(1), apiError(2), apiError(3, { statusCode: 404 })]),
      { lastError: terminal },
    );
    const wrapped = new Error("workflow wrapper", { cause: mixed });
    expect(exhaustedGatewaySdkRetries(wrapped)).toBe(false);
    expect(isTerminalProviderApiError(wrapped)).toBe(true);
  });
  it.each([
    ["single raw 502", apiError(1)],
    ["only two SDK attempts", envelope([apiError(1), apiError(2)])],
    [
      "sparse three-attempt array",
      (() => {
        const sparse: ReturnType<typeof apiError>[] = [];
        sparse[0] = apiError(1);
        sparse[2] = apiError(3);
        return envelope(sparse);
      })(),
    ],
    [
      "duplicate request IDs",
      envelope([apiError(1), apiError(1), apiError(3)]),
    ],
    [
      "mixed 503",
      envelope([apiError(1), apiError(2, { statusCode: 503 }), apiError(3)]),
    ],
    [
      "mixed 429",
      envelope([apiError(1), apiError(2, { statusCode: 429 }), apiError(3)]),
    ],
    [
      "missing structured type",
      envelope([apiError(1, { data: {} }), apiError(2), apiError(3)]),
    ],
    [
      "missing gateway header",
      envelope([
        apiError(1, { responseHeaders: {} }),
        apiError(2),
        apiError(3),
      ]),
    ],
    [
      "malformed error body",
      envelope([
        apiError(1, { responseBody: "malformed" }),
        apiError(2),
        apiError(3),
      ]),
    ],
    [
      "oversized body",
      envelope([
        apiError(1, { responseBody: "x".repeat(32769) }),
        apiError(2),
        apiError(3),
      ]),
    ],
    [
      "mismatched body ID",
      envelope([
        apiError(1, {
          responseHeaders: {
            "x-gateway-request-id": "gw_1798384211787_00000z",
          },
        }),
        apiError(2),
        apiError(3),
      ]),
    ],
    [
      "wrong SDK exhaustion reason",
      Object.assign(envelope(), { reason: "errorNotRetryable" }),
    ],
    ["plain text mimic", new Error(message)],
  ] as const)("keeps ordinary recovery for %s", (_label, error) => {
    expect(exhaustedGatewaySdkRetries(error)).toBe(false);
    expect(isTerminalProviderApiError(error)).toBe(false);
    expect(isWorkflowStepAutoRecoverable(error)).toBe(true);
  });
});

describe("managed Gateway circuit exhaustion", () => {
  const base = "https://gateway.fixture.invalid/v1";
  const model = "fixture-model";
  const message = `All routes for ${model} are temporarily unavailable: circuit breaker open after repeated upstream failures.`;
  function attempt(i: number, overrides: Record<string, unknown> = {}) {
    const requestId = `gw_1798384211787_${i.toString(36).padStart(6, "0")}`;
    return Object.assign(new Error(message), {
      name: "AI_APICallError",
      url: base + "/responses",
      statusCode: 503,
      isRetryable: true,
      data: { error: { type: "ServiceUnavailableError", message } },
      responseHeaders: {
        "x-gateway-request-id": requestId,
        "retry-after": "30",
      },
      responseBody: JSON.stringify({
        error: {
          type: "ServiceUnavailableError",
          message,
          requestId,
          failures: [],
        },
      }),
      ...overrides,
    });
  }
  function retry(errors = [attempt(1), attempt(2), attempt(3)]) {
    return Object.assign(new Error("Retry exhausted"), {
      name: "AI_RetryError",
      reason: "maxRetriesExceeded",
      errors,
      lastError: errors.at(-1),
    });
  }
  it("accepts only a complete managed origin/model-specific SDK exhaustion", () => {
    expect(
      exhaustedManagedGatewayCircuitRequestIds(retry(), base, model),
    ).toHaveLength(3);
    expect(
      exhaustedManagedGatewayCircuitRequestIds(retry(), undefined, model),
    ).toBeNull();
    expect(
      exhaustedManagedGatewayCircuitRequestIds(retry(), base, "other-model"),
    ).toBeNull();
    expect(exhaustedGatewaySdkRetries(retry())).toBe(false);
    expect(isWorkflowStepAutoRecoverable(retry())).toBe(true); // generic interpretation unchanged
  });
  it("requires the final lastError and never traverses a mismatched retry envelope", () => {
    const exact = retry();
    expect(
      exhaustedManagedGatewayCircuitRequestIds(
        new Error("wrapper", { cause: exact }),
        base,
        model,
      ),
    ).toHaveLength(3);
    for (const error of [
      Object.assign(retry(), { lastError: attempt(99) }),
      Object.assign(retry(), { lastError: undefined }),
      Object.assign(
        retry([attempt(1), attempt(2, { statusCode: 429 }), attempt(3)]),
        { cause: exact },
      ),
      Object.assign(retry([attempt(1), attempt(2)]), { lastError: exact }),
      Object.assign(new Error("wrapper"), { lastError: exact }),
    ])
      expect(
        exhaustedManagedGatewayCircuitRequestIds(error, base, model),
      ).toBeNull();
  });
  it.each([
    ["single attempt", attempt(1)],
    ["text only", new Error(message)],
    ["partial exhaustion", retry([attempt(1), attempt(2)])],
    [
      "mixed 429",
      retry([attempt(1), attempt(2, { statusCode: 429 }), attempt(3)]),
    ],
    [
      "mixed 502",
      retry([attempt(1), attempt(2, { statusCode: 502 }), attempt(3)]),
    ],
    ["generic 503", retry([attempt(1), attempt(2, { data: {} }), attempt(3)])],
    [
      "foreign origin",
      retry([
        attempt(1),
        attempt(2, { url: "https://other.fixture.invalid/v1/responses" }),
        attempt(3),
      ]),
    ],
    [
      "wrong path",
      retry([attempt(1), attempt(2, { url: base + "/elsewhere" }), attempt(3)]),
    ],
    ["duplicate", retry([attempt(1), attempt(1), attempt(3)])],
    [
      "wrong cooldown",
      retry([
        attempt(1),
        attempt(2, {
          responseHeaders: {
            "retry-after": "1",
            "x-gateway-request-id": "gw_1798384211787_000002",
          },
        }),
        attempt(3),
      ]),
    ],
    [
      "malformed body",
      retry([attempt(1), attempt(2, { responseBody: "{}" }), attempt(3)]),
    ],
  ] as const)("does not classify %s", (_name, error) => {
    expect(
      exhaustedManagedGatewayCircuitRequestIds(error, base, model),
    ).toBeNull();
  });
});

describe("isWorkflowStepAutoRecoverable", () => {
  it("keeps backoff steps fast within seconds", () => {
    expect(
      Math.max(...WORKFLOW_STEP_RECOVERY_BACKOFF_SECONDS),
    ).toBeLessThanOrEqual(45);
  });

  it("recovers from unknown, tool, quota, and mid-stream errors", () => {
    expect(
      isWorkflowStepAutoRecoverable(new Error("Unexpected stream glitch")),
    ).toBe(true);
    expect(
      isWorkflowStepAutoRecoverable(new Error("Tool execution failed")),
    ).toBe(true);
    expect(
      isWorkflowStepAutoRecoverable(new Error("Monthly usage quota reached")),
    ).toBe(true);
  });

  it("does not recover on user abort, credit exhaustion, usage window, or content policy block", () => {
    const abortErr = Object.assign(new Error("Aborted"), {
      name: "AbortError",
    });
    expect(isWorkflowStepAutoRecoverable(abortErr)).toBe(false);
    expect(
      isWorkflowStepAutoRecoverable(
        new Error("Your account has run out of credits"),
      ),
    ).toBe(false);
    expect(
      isWorkflowStepAutoRecoverable(new Error("5-hour usage window is full")),
    ).toBe(false);
    expect(
      isWorkflowStepAutoRecoverable(new Error("Blocked by content policy 451")),
    ).toBe(false);
    const setupFatal = Object.assign(new Error("Session is archived"), {
      name: "FatalError",
    });
    expect(isWorkflowStepAutoRecoverable(setupFatal)).toBe(false);
  });

  it("never replays a step explicitly marked FatalError after possible tool execution", () => {
    expect(
      isWorkflowStepAutoRecoverable(
        Object.assign(
          new Error("provider stream closed after tool execution"),
          { name: "FatalError" },
        ),
      ),
    ).toBe(false);
  });

  it("does not retry structured 400 invalid_request_error unless it is auto-fixable", () => {
    const structuredInvalidReq = Object.assign(
      new Error("model: invalid model id"),
      {
        statusCode: 400,
        isRetryable: false,
        data: { error: { type: "invalid_request_error" } },
      },
    );
    expect(isWorkflowStepAutoRecoverable(structuredInvalidReq)).toBe(false);

    const wrappedFatal = Object.assign(new Error("model: invalid model id"), {
      name: "FatalError",
      cause: structuredInvalidReq,
    });
    expect(isWorkflowStepAutoRecoverable(wrappedFatal)).toBe(false);

    const overflowInvalidReq = Object.assign(
      new Error("prompt is too long: 210000 tokens > 200000 maximum"),
      {
        statusCode: 400,
        isRetryable: false,
        data: { error: { type: "invalid_request_error" } },
      },
    );
    expect(isWorkflowStepAutoRecoverable(overflowInvalidReq)).toBe(true);
  });
});

describe("workflow retry queue delivery budget", () => {
  it("does not schedule a lost outcome even with an unused retry budget", async () => {
    const { canScheduleRetryRecovery } =
      await import("./recoverable-step-error");
    expect(
      canScheduleRetryRecovery({
        errorCategory: "durable_step_lost",
        consecutiveRecoveries: 0,
        retryDeliveriesUsed: 0,
      }),
    ).toBe(false);
  });
  it("max consecutive recoveries and backoff stay within worker limits", async () => {
    const {
      MAX_CONSECUTIVE_STEP_RECOVERIES,
      WORKFLOW_STEP_RECOVERY_BACKOFF_SECONDS,
    } = await import("./recoverable-step-error");

    expect(MAX_CONSECUTIVE_STEP_RECOVERIES).toBeGreaterThanOrEqual(8);
    // The cumulative delivery budget binds at 4 recoveries; the reachable
    // backoff window over those 4 is 1+3+5+8 = 17s.
    const affordableRecoveries = 4;
    const reachableBackoff = Array.from(
      { length: affordableRecoveries },
      (_, i) =>
        WORKFLOW_STEP_RECOVERY_BACKOFF_SECONDS[
          Math.min(i, WORKFLOW_STEP_RECOVERY_BACKOFF_SECONDS.length - 1)
        ]!,
    ).reduce((a, b) => a + b, 0);
    expect(reachableBackoff).toBeGreaterThanOrEqual(15);
  });

  it("canScheduleRetryRecovery stops at the per-storm cap", async () => {
    const { canScheduleRetryRecovery, MAX_CONSECUTIVE_STEP_RECOVERIES } =
      await import("./recoverable-step-error");

    expect(
      canScheduleRetryRecovery({
        consecutiveRecoveries: MAX_CONSECUTIVE_STEP_RECOVERIES,
        retryDeliveriesUsed: 0,
      }),
    ).toBe(false);
    expect(
      canScheduleRetryRecovery({
        consecutiveRecoveries: MAX_CONSECUTIVE_STEP_RECOVERIES - 1,
        retryDeliveriesUsed: 0,
      }),
    ).toBe(true);
  });

  it("enforces the cumulative delivery budget across separated recovery windows", async () => {
    const {
      canScheduleRetryRecovery,
      MAX_WORKFLOW_QUEUE_DELIVERIES,
      WORKFLOW_DELIVERY_BASELINE,
      WORKFLOW_RETRY_DELIVERIES_PER_RECOVERY,
    } = await import("./recoverable-step-error");

    // Simulate three separated storms (consecutive counter resets between
    // storms); the cumulative budget must cut off retries so the total stays
    // within the 48-delivery ceiling.
    let retryDeliveriesUsed = 0;
    let scheduled = 0;
    for (let storm = 0; storm < 3; storm++) {
      let consecutive = 0;
      while (
        canScheduleRetryRecovery({
          consecutiveRecoveries: consecutive,
          retryDeliveriesUsed,
        })
      ) {
        consecutive += 1;
        retryDeliveriesUsed += WORKFLOW_RETRY_DELIVERIES_PER_RECOVERY;
        scheduled += 1;
      }
    }
    const maxAffordableRetries = Math.floor(
      (MAX_WORKFLOW_QUEUE_DELIVERIES - WORKFLOW_DELIVERY_BASELINE) /
        WORKFLOW_RETRY_DELIVERIES_PER_RECOVERY,
    );
    expect(scheduled).toBe(maxAffordableRetries);
    expect(
      WORKFLOW_DELIVERY_BASELINE + retryDeliveriesUsed,
    ).toBeLessThanOrEqual(MAX_WORKFLOW_QUEUE_DELIVERIES);
  });

  it("pins per-recovery delivery constants and compaction pricing", async () => {
    const {
      WORKFLOW_RETRY_DELIVERIES_PER_RECOVERY,
      WORKFLOW_COMPACTION_RETRY_DELIVERIES,
      MAX_WORKFLOW_QUEUE_DELIVERIES,
      WORKFLOW_DELIVERY_BASELINE,
      canScheduleRetryRecovery,
    } = await import("./recoverable-step-error");

    expect(WORKFLOW_RETRY_DELIVERIES_PER_RECOVERY).toBe(6);
    expect(WORKFLOW_COMPACTION_RETRY_DELIVERIES).toBe(7);

    // Normal path: 4 recoveries of 6 = 24; 22 + 24 = 46 <= 48.
    let used = 0;
    let normalCount = 0;
    while (
      canScheduleRetryRecovery({
        consecutiveRecoveries: normalCount,
        retryDeliveriesUsed: used,
        upcomingRecoveryDeliveries: WORKFLOW_RETRY_DELIVERIES_PER_RECOVERY,
      })
    ) {
      used += WORKFLOW_RETRY_DELIVERIES_PER_RECOVERY;
      normalCount += 1;
    }
    expect(normalCount).toBe(4);
    expect(used).toBe(24);
    expect(WORKFLOW_DELIVERY_BASELINE + used).toBeLessThanOrEqual(
      MAX_WORKFLOW_QUEUE_DELIVERIES,
    );

    // Compaction path: 3 recoveries of 7 = 21; 22 + 21 = 43 <= 48, and the
    // 4th is rejected (22 + 21 + 7 = 50 > 48).
    used = 0;
    let compactionCount = 0;
    while (
      canScheduleRetryRecovery({
        consecutiveRecoveries: compactionCount,
        retryDeliveriesUsed: used,
        upcomingRecoveryDeliveries: WORKFLOW_COMPACTION_RETRY_DELIVERIES,
      })
    ) {
      used += WORKFLOW_COMPACTION_RETRY_DELIVERIES;
      compactionCount += 1;
    }
    expect(compactionCount).toBe(3);
    expect(used).toBe(21);
    expect(WORKFLOW_DELIVERY_BASELINE + used).toBeLessThanOrEqual(
      MAX_WORKFLOW_QUEUE_DELIVERIES,
    );
  });

  it("caps provider no-output retries even when the queue budget still has room", async () => {
    const { canScheduleRetryRecovery, MAX_NO_OUTPUT_RETRIES_PER_SEGMENT } =
      await import("./recoverable-step-error");
    expect(MAX_NO_OUTPUT_RETRIES_PER_SEGMENT).toBe(2);
    const base = {
      consecutiveRecoveries: 0,
      retryDeliveriesUsed: 0,
      errorCategory: "no_output" as const,
    };
    expect(canScheduleRetryRecovery({ ...base, noOutputRetriesUsed: 1 })).toBe(
      true,
    );
    expect(canScheduleRetryRecovery({ ...base, noOutputRetriesUsed: 2 })).toBe(
      false,
    );
  });
  it("terminal reconcile/telemetry decisions retry any failed part", async () => {
    const { decideTerminalReconcileNeeded, decideTerminalTelemetryNeeded } =
      await import("./recoverable-step-error");
    // Happy path persisted both -> no retry.
    expect(
      decideTerminalReconcileNeeded({ reconciled: true, failed: false }),
    ).toBe(false);
    expect(
      decideTerminalTelemetryNeeded({
        telemetryPersisted: true,
        failed: false,
      }),
    ).toBe(false);
    // Reconcile succeeded, telemetry failed -> retry telemetry only.
    expect(
      decideTerminalReconcileNeeded({ reconciled: true, failed: false }),
    ).toBe(false);
    expect(
      decideTerminalTelemetryNeeded({
        telemetryPersisted: false,
        failed: false,
      }),
    ).toBe(true);
    // Reconcile failed, telemetry succeeded -> retry reconcile only.
    expect(
      decideTerminalReconcileNeeded({ reconciled: false, failed: false }),
    ).toBe(true);
    expect(
      decideTerminalTelemetryNeeded({
        telemetryPersisted: true,
        failed: false,
      }),
    ).toBe(false);
    // Failed terminal state after happy path -> retry both.
    expect(
      decideTerminalReconcileNeeded({ reconciled: true, failed: true }),
    ).toBe(true);
    expect(
      decideTerminalTelemetryNeeded({ telemetryPersisted: true, failed: true }),
    ).toBe(true);
  });

  it("charges path-specific recovery cost and disables implicit model step retries", async () => {
    const src = await Bun.file(
      new URL("../../app/workflows/chat.ts", import.meta.url),
    ).text();
    expect(src).not.toContain(
      "retryDeliveriesUsed += WORKFLOW_RETRY_DELIVERIES_PER_RECOVERY;",
    );
    expect(src).toContain("retryDeliveriesUsed += upcomingRecoveryCost;");
    expect(src).toContain("runAgentStep.maxRetries = 0;");
    expect(src).toContain("noOutputRetriesUsed");
  });

  it("fatal path persists error finishReason and records telemetry at most once", async () => {
    const src = await Bun.file(
      new URL("../../app/workflows/chat.ts", import.meta.url),
    ).text();
    expect(src).toContain('terminalState === "failed"');
    expect(src).toContain("resolveTerminalTelemetryRetryStopCause({");
    expect(src).toContain("unexpectedFailure: Boolean(caughtError)");
    expect(
      resolveTerminalTelemetryRetryStopCause({
        resolvedCause: "stop",
        terminalFailed: true,
        unexpectedFailure: true,
      }),
    ).toBe("error");
    expect(
      resolveTerminalTelemetryRetryStopCause({
        resolvedCause: "spend_capped",
        terminalFailed: true,
        unexpectedFailure: false,
      }),
    ).toBe("spend_capped");
    expect(src).toContain("didRecordWorkflowTelemetry");
    expect(src).toContain("runAgentWorkflow");
  });
});
