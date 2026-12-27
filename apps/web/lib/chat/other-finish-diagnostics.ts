/** Strict log projection. Never serialize raw SDK objects, headers, bodies,
 * messages, tool arguments/results, warnings or provider metadata. */
const FINISH_REASONS = new Set([
  "stop",
  "length",
  "content-filter",
  "tool-calls",
  "error",
  "other",
  "unknown",
]);
const RAW_FINISH_REASONS = new Set([
  ...FINISH_REASONS,
  "tool_calls",
  "tool_use",
  "function_call",
  "end_turn",
  "max_tokens",
  "max_output_tokens",
  "stop_sequence",
  "content_filter",
  "provider_stop",
  "provider_other",
  "provider_tool_use",
  "safety",
  "recitation",
  "malformed_function_call",
  "blocklist",
  "prohibited_content",
  "spii",
  "finish_reason_unspecified",
]);
const PROVIDERS = new Set([
  "openai",
  "openai.chat",
  "openai.responses",
  "openai-compatible",
  "openai-compatible.chat",
  "anthropic",
  "anthropic.messages",
  "google",
  "google.generative-ai",
  "google.generative_ai",
  "entry-gateway",
  "gateway",
]);
const PROVIDER_STATUSES = new Set([
  "completed",
  "incomplete",
  "failed",
  "cancelled",
  "canceled",
  "queued",
  "in_progress",
  "requires_action",
]);
const INCOMPLETE_REASONS = new Set([
  "max_output_tokens",
  "content_filter",
  "max_tokens",
  "reasoning_budget_exhausted",
]);
const MAX_COUNT = 1_000_000_000;
const SAMPLE_STEPS = 8;
const SAMPLE_TOOL_PARTS = 256;

function get(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}
function safeCount(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_COUNT
    ? value
    : null;
}
function arrayCount(value: unknown): number | null {
  return Array.isArray(value) ? Math.min(value.length, MAX_COUNT) : null;
}
function safeEnum(value: unknown, allowed: ReadonlySet<string>): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > 64) return "other";
  const normalized = value.toLowerCase();
  return allowed.has(normalized) ? normalized : "other";
}
function safeStatusCode(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
    ? value
    : null;
}
function safeModelId(
  value: unknown,
  catalog: readonly { id: string }[],
): string | null {
  if (value === "auto") return value;
  if (
    typeof value !== "string" ||
    value.length > 128 ||
    !/^[A-Za-z0-9][A-Za-z0-9._:/+-]*$/.test(value)
  )
    return null;
  // A provider/user-controlled identifier is not itself proof of an allowed
  // log value. Require exact catalog identity, and omit credential-shaped IDs.
  if (
    /(?:^|[/:._-])(?:sk|pk|ghp|gho|github_pat|xox[baprs]|bearer|api[_-]?key|secret)[_-]/i.test(
      value,
    )
  )
    return null;
  return catalog.some((entry) => entry.id === value) ? value : null;
}
function safeRunId(value: unknown): string | null {
  return typeof value === "string" && /^wrun_[A-Za-z0-9_-]{1,120}$/.test(value)
    ? value
    : null;
}
function safeUsage(usage: unknown) {
  return {
    inputTokens: safeCount(get(usage, "inputTokens")),
    outputTokens: safeCount(get(usage, "outputTokens")),
    totalTokens: safeCount(get(usage, "totalTokens")),
    cacheReadTokens: safeCount(
      get(get(usage, "inputTokenDetails"), "cacheReadTokens"),
    ),
    cacheWriteTokens: safeCount(
      get(get(usage, "inputTokenDetails"), "cacheWriteTokens"),
    ),
    reasoningTokens: safeCount(
      get(get(usage, "outputTokenDetails"), "reasoningTokens"),
    ),
  };
}
function flags(value: unknown) {
  if (!Array.isArray(value))
    return {
      count: null,
      sampled: 0,
      invalid: 0,
      providerExecuted: 0,
      preliminary: 0,
    };
  const sampled = value.slice(0, SAMPLE_TOOL_PARTS);
  return {
    count: arrayCount(value),
    sampled: sampled.length,
    invalid: sampled.filter((v) => get(v, "invalid") === true).length,
    providerExecuted: sampled.filter((v) => get(v, "providerExecuted") === true)
      .length,
    preliminary: sampled.filter((v) => get(v, "preliminary") === true).length,
  };
}

export type OtherFinishDiagnosticInput = {
  workflowRunId: string;
  selectedModelId: string | undefined;
  modelId: string | undefined;
  modelCatalog: readonly { id: string }[];
  finishReason: unknown;
  rawFinishReason: unknown;
  stepUsage: unknown;
  steps: readonly unknown[];
  phase: "resolved" | "completed-step-recovery";
  invocationFinishReason: unknown;
  recoveredFinishReason?: unknown;
  metadataReconstructed: boolean;
  metadataUnconfirmed: boolean;
  stepFinished: boolean;
  streamOutputObserved: boolean;
  streamWriteFailed: boolean;
  liveToolCount: number;
  completedToolCount?: number;
  providerQuotaExhausted: boolean;
};

export function buildOtherFinishDiagnostic(input: OtherFinishDiagnosticInput) {
  try {
    const stepDiagnostics = input.steps.slice(0, SAMPLE_STEPS).map((step) => {
      const model = get(step, "model");
      const response = get(step, "response");
      const body = get(response, "body");
      return {
        stepNumber: safeCount(get(step, "stepNumber")),
        provider: safeEnum(get(model, "provider"), PROVIDERS),
        modelId: safeModelId(get(model, "modelId"), input.modelCatalog),
        finishReason: safeEnum(get(step, "finishReason"), FINISH_REASONS),
        rawFinishReason: safeEnum(
          get(step, "rawFinishReason"),
          RAW_FINISH_REASONS,
        ),
        usage: safeUsage(get(step, "usage")),
        warningCount: arrayCount(get(step, "warnings")),
        contentCount: arrayCount(get(step, "content")),
        toolCalls: flags(get(step, "toolCalls")),
        toolResults: flags(get(step, "toolResults")),
        providerStatus: safeEnum(get(body, "status"), PROVIDER_STATUSES),
        httpStatus:
          safeStatusCode(get(response, "statusCode")) ??
          safeStatusCode(get(response, "status")),
        incompleteReason: safeEnum(
          get(get(body, "incomplete_details"), "reason"),
          INCOMPLETE_REASONS,
        ),
        responseMessageCount: arrayCount(get(response, "messages")),
      };
    });
    return {
      workflowRunId: safeRunId(input.workflowRunId),
      modelId: safeModelId(input.modelId, input.modelCatalog),
      selectedModelId: safeModelId(input.selectedModelId, input.modelCatalog),
      finishReason: safeEnum(input.finishReason, FINISH_REASONS),
      rawFinishReason: safeEnum(input.rawFinishReason, RAW_FINISH_REASONS),
      usage: safeUsage(input.stepUsage),
      stepCount: arrayCount(input.steps),
      stepDiagnostics,
      recovery: {
        phase:
          input.phase === "completed-step-recovery"
            ? "completed-step-recovery"
            : "resolved",
        invocationFinishReason: safeEnum(
          input.invocationFinishReason,
          FINISH_REASONS,
        ),
        recoveredFinishReason: safeEnum(
          input.recoveredFinishReason,
          FINISH_REASONS,
        ),
        metadataReconstructed: input.metadataReconstructed === true,
        metadataUnconfirmed: input.metadataUnconfirmed === true,
        stepFinished: input.stepFinished === true,
        streamOutputObserved: input.streamOutputObserved === true,
        streamWriteFailed: input.streamWriteFailed === true,
        liveToolCount: safeCount(input.liveToolCount),
        completedToolCount: safeCount(input.completedToolCount),
        providerQuotaExhausted: input.providerQuotaExhausted === true,
      },
    };
  } catch {
    // Diagnosis can never replace the original step outcome; do not serialize
    // the exception (which may be a provider-controlled object).
    return {
      workflowRunId: safeRunId(input.workflowRunId),
      finishReason: "other",
      diagnosticsUnavailable: true,
    };
  }
}
