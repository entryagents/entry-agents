import type { LanguageModelUsage } from "ai";
import type { WebAgentStepCostBreakdown, WebAgentUIMessage } from "@/app/types";

export type MainStepCostReceipt =
  | { kind: "matched"; costUsd: number }
  | { kind: "legacy" }
  | { kind: "incomplete" };

function validTokens(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function validCost(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
function cacheRead(usage: LanguageModelUsage | undefined): number {
  return (
    usage?.inputTokenDetails?.cacheReadTokens ?? usage?.cachedInputTokens ?? 0
  );
}
function fingerprint(step: WebAgentStepCostBreakdown) {
  return JSON.stringify([
    step.stepNumber,
    step.modelId ?? null,
    step.finishReason,
    step.usage?.inputTokens ?? null,
    step.usage?.outputTokens ?? null,
    cacheRead(step.usage),
    step.usage?.inputTokenDetails?.cacheWriteTokens ?? null,
    step.cost ?? null,
  ]);
}
function sameModel(step: string | undefined, model: string): boolean {
  if (!step || step === model) return true;
  // A gateway's public namespaced model and SDK bare model can identify
  // the same route. Do not merge two different provider-qualified IDs.
  if (step.includes("/") === model.includes("/")) return false;
  return (
    step.slice(step.lastIndexOf("/") + 1) ===
    model.slice(model.lastIndexOf("/") + 1)
  );
}

/** Main usage_events rows represent this workflow run, not the complete
 * assistant turn carried across continuations. Step costs are pre-deal
 * provider estimates recorded at the actual step's pricing time, not
 * ledger credits (which may include a model-deal stretch multiplier).
 * Only use exact, complete, attributed new receipts. Never fill missing
 * current-step cost by charging another step's context/TTL rate. */
export function getMainStepCostReceipt(input: {
  modelId: string;
  totalUsage: LanguageModelUsage;
  response: WebAgentUIMessage;
  previousResponse?: WebAgentUIMessage;
}): MainStepCostReceipt {
  const breakdown = input.response.metadata?.stepBreakdown;
  if (breakdown === undefined) return { kind: "legacy" };
  const prior = input.previousResponse?.metadata?.stepBreakdown ?? [];
  if (input.previousResponse && input.previousResponse.id !== input.response.id)
    return { kind: "incomplete" };
  const priorUsage = input.previousResponse?.metadata?.totalMessageUsage;
  if (
    prior.length === 0 &&
    ((priorUsage?.inputTokens ?? 0) > 0 || (priorUsage?.outputTokens ?? 0) > 0)
  )
    return { kind: "incomplete" };
  if (
    prior.length > breakdown.length ||
    prior.some((step, i) => fingerprint(step) !== fingerprint(breakdown[i]!))
  )
    return { kind: "incomplete" };
  const steps = breakdown.slice(prior.length);
  if (steps.length === 0) return { kind: "incomplete" };
  const seen = new Set(prior.map((step) => step.stepNumber));
  if (seen.size !== prior.length) return { kind: "incomplete" };
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let costUsd = 0;
  for (const step of steps) {
    const usage = step.usage;
    if (
      !validTokens(step.stepNumber) ||
      step.stepNumber === 0 ||
      seen.has(step.stepNumber) ||
      !sameModel(step.modelId, input.modelId) ||
      !validTokens(usage?.inputTokens) ||
      !validTokens(usage?.outputTokens) ||
      !validTokens(cacheRead(usage)) ||
      !validCost(step.cost)
    )
      return { kind: "incomplete" };
    seen.add(step.stepNumber);
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
    cachedInputTokens += cacheRead(usage);
    costUsd += step.cost;
  }
  if (
    !validCost(costUsd) ||
    !validTokens(inputTokens) ||
    !validTokens(outputTokens) ||
    inputTokens !== input.totalUsage.inputTokens ||
    outputTokens !== input.totalUsage.outputTokens ||
    cachedInputTokens !== cacheRead(input.totalUsage)
  )
    return { kind: "incomplete" };
  return { kind: "matched", costUsd };
}
