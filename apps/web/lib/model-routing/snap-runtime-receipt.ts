import {
  COMPLEXITIES,
  TASK_FAMILIES,
  SNAP_DECISION_MODEL,
  parseSnapResponse,
  type DecisionLabels,
} from "./snap-decision";
import { SNAP_PILOT_RESERVE_MICROS } from "./snap-runtime-config";

type Choice<T extends string> = {
  type: "choice";
  choice: T;
  probabilities: Record<T, number>;
  confidence: number;
};
export type SnapPilotReceipt = {
  requestId: string;
  inputTokens: number;
  accountedMicros: number;
  answers: {
    family: Choice<DecisionLabels["family"]>;
    complexity: Choice<DecisionLabels["complexity"]>;
  } | null;
  labels: DecisionLabels | null;
  fallbackReason: "shadow_only" | "uncertain" | "invalid_or_low_confidence";
};
function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function probability(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
  );
}
function exactKeys(value: Record<string, unknown>, keys: readonly string[]) {
  return (
    Object.keys(value).length === keys.length &&
    keys.every((k) => Object.hasOwn(value, k))
  );
}
function safeChoice<T extends string>(
  value: unknown,
  options: readonly T[],
): Choice<T> | null {
  const answer = record(value);
  if (
    !answer ||
    !exactKeys(answer, ["type", "choice", "probabilities", "confidence"]) ||
    answer.type !== "choice" ||
    !options.includes(answer.choice as T) ||
    !probability(answer.confidence)
  )
    return null;
  const probs = record(answer.probabilities);
  if (
    !probs ||
    !exactKeys(probs, options) ||
    !options.every((k) => probability(probs[k]))
  )
    return null;
  const probabilities = Object.fromEntries(
    options.map((k) => [k, probs[k]]),
  ) as Record<T, number>;
  if (
    Math.abs(options.reduce((sum, k) => sum + probabilities[k], 0) - 1) >
      0.011 ||
    options.some((k) => probabilities[k] > probabilities[answer.choice as T])
  )
    return null;
  return {
    type: "choice",
    choice: answer.choice as T,
    probabilities,
    confidence: answer.confidence,
  };
}

/** Financial validity and label confidence are separate. A valid native
 * receipt still consumes sponsored funds when the labels are rejected.
 * Retain only fixed enums, probabilities and bounded receipt fields. */
export function readSnapPilotReceipt(body: unknown): SnapPilotReceipt | null {
  const result = record(body);
  const usage = record(result?.usage);
  const gateway = record(result?.gateway);
  if (
    result?.model !== SNAP_DECISION_MODEL ||
    !usage ||
    !gateway ||
    gateway.cost_basis !== "known_input_tokens" ||
    typeof gateway.request_id !== "string" ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(gateway.request_id) ||
    !Number.isSafeInteger(usage.input_tokens) ||
    (usage.input_tokens as number) <= 0 ||
    (usage.input_tokens as number) > 393_216 ||
    usage.output_tokens !== 0 ||
    typeof gateway.estimated_cost_usd !== "number" ||
    !Number.isFinite(gateway.estimated_cost_usd) ||
    gateway.estimated_cost_usd <= 0 ||
    gateway.estimated_cost_usd > 0.016
  )
    return null;
  const inputTokens = usage.input_tokens as number;
  const accountedMicros = Math.max(
    Math.ceil(gateway.estimated_cost_usd * 1_000_000),
    Math.ceil(inputTokens * 0.04),
  );
  if (accountedMicros > SNAP_PILOT_RESERVE_MICROS) return null;
  const answers = record(result.answers);
  const family =
    answers && exactKeys(answers, ["family", "complexity"])
      ? safeChoice(answers.family, TASK_FAMILIES)
      : null;
  const complexity =
    answers && exactKeys(answers, ["family", "complexity"])
      ? safeChoice(answers.complexity, COMPLEXITIES)
      : null;
  const labels = parseSnapResponse(body, true);
  return {
    requestId: gateway.request_id,
    inputTokens,
    accountedMicros,
    answers: family && complexity ? { family, complexity } : null,
    labels,
    fallbackReason: labels
      ? labels.complexity === "uncertain"
        ? "uncertain"
        : "shadow_only"
      : "invalid_or_low_confidence",
  };
}
