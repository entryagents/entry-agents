import { z } from "zod";
import type { WebAgentMessageMetadata } from "@/app/types";
export const SNAP_EXECUTION_MAX_STEPS = 16;
const count = z.number().int().min(0).max(10_000_000_000);
const numberOrNull = count.nullable();
const modelId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/)
  .nullable();
const route = z
  .object({
    routeIdentity: z.string().regex(/^gre1_route_[a-f0-9]{64}$/),
    revision: z.string().regex(/^gre1_rev_[a-f0-9]{64}$/),
    tariffIdentity: z.string().regex(/^gre1_tariff_[a-f0-9]{64}$/),
  })
  .strict();
const stepSchema = z
  .object({
    stepNumber: count,
    modelId,
    modelIdentityBasis: z.enum(["sdk_report_or_admitted_fallback", "unknown"]),
    route: route.nullable(),
    inputTokens: numberOrNull,
    outputTokens: numberOrNull,
    cacheReadTokens: numberOrNull,
    cacheWriteTokens: numberOrNull,
    cacheReadState: z.enum(["unknown", "zero_observed", "positive_observed"]),
    estimatedCostMicros: numberOrNull,
    costUnverified: z.boolean(),
  })
  .strict();
const observationSchema = z
  .object({
    version: z.literal(1),
    outcome: z.enum(["finished", "failed", "interrupted"]),
    scope: z.literal("origin_run_main_steps"),
    stepCount: count,
    truncated: z.boolean(),
    steps: z.array(stepSchema).max(SNAP_EXECUTION_MAX_STEPS),
    knownEstimateSubtotalMicros: numberOrNull,
    spendBasis: z.literal("known_step_estimates_not_invoice"),
    usageCostUnverified: z.boolean(),
  })
  .strict();
export type SnapExecutionObservation = z.infer<typeof observationSchema>;
export type SnapObservedOutcome = SnapExecutionObservation["outcome"];
function safeCount(value: unknown): number | null {
  const parsed = count.safeParse(value);
  return parsed.success ? parsed.data : null;
}
function safeModel(value: unknown): string | null {
  const parsed = modelId.safeParse(value);
  return parsed.success ? parsed.data : null;
}
// An explicit SDK cache-read zero is evidence of zero read in that step,
// not evidence of a permanently cold route. Missing details remain unknown;
// deprecated zero defaults must not manufacture cold-cache evidence.
export function projectSnapExecutionObservation(
  outcome: SnapObservedOutcome,
  metadata: WebAgentMessageMetadata | undefined,
): SnapExecutionObservation {
  const source = Array.isArray(metadata?.stepBreakdown)
    ? metadata.stepBreakdown
    : [];
  const seen = new Set<number>();
  const steps = source.slice(0, SNAP_EXECUTION_MAX_STEPS).flatMap((step) => {
    const stepNumber = safeCount(step.stepNumber);
    if (stepNumber === null || stepNumber === 0 || seen.has(stepNumber))
      return [];
    seen.add(stepNumber);
    const inputTokens = safeCount(step.usage?.inputTokens);
    const outputTokens = safeCount(step.usage?.outputTokens);
    const explicitRead = safeCount(
      step.usage?.inputTokenDetails?.cacheReadTokens,
    );
    const legacyRead = safeCount(step.usage?.cachedInputTokens);
    const reportedRead =
      explicitRead ??
      (legacyRead !== null && legacyRead > 0 ? legacyRead : null);
    const reportedWrite = safeCount(
      step.usage?.inputTokenDetails?.cacheWriteTokens,
    );
    const cacheReadTokens =
      reportedRead !== null &&
      inputTokens !== null &&
      reportedRead <= inputTokens
        ? reportedRead
        : null;
    const cacheWriteTokens =
      reportedWrite !== null &&
      inputTokens !== null &&
      reportedWrite <= inputTokens - (cacheReadTokens ?? 0)
        ? reportedWrite
        : null;
    const estimatedCostMicros =
      typeof step.cost === "number" &&
      Number.isFinite(step.cost) &&
      step.cost >= 0
        ? safeCount(Math.floor(step.cost * 1e6))
        : null;
    // This is the trusted committed step metadata, never a raw header map.
    const observedRoute = route.safeParse(step.gatewayRouteEvidence);
    const recordedModelId = safeModel(step.modelId);
    return [
      {
        stepNumber,
        modelId: recordedModelId,
        modelIdentityBasis:
          recordedModelId === null
            ? ("unknown" as const)
            : ("sdk_report_or_admitted_fallback" as const),
        route: observedRoute.success ? observedRoute.data : null,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        cacheReadState:
          cacheReadTokens === null
            ? ("unknown" as const)
            : cacheReadTokens === 0
              ? ("zero_observed" as const)
              : ("positive_observed" as const),
        estimatedCostMicros,
        costUnverified:
          step.usageCostUnverified === true ||
          estimatedCostMicros === null ||
          inputTokens === null ||
          outputTokens === null,
      },
    ];
  });
  const known = steps.flatMap((s) =>
    s.estimatedCostMicros === null ? [] : [s.estimatedCostMicros],
  );
  const truncated = source.length !== steps.length;
  return {
    version: 1,
    outcome,
    scope: "origin_run_main_steps",
    stepCount: Math.min(source.length, 10_000_000_000),
    truncated,
    steps,
    knownEstimateSubtotalMicros: known.length
      ? safeCount(known.reduce((sum, n) => sum + n, 0))
      : null,
    spendBasis: "known_step_estimates_not_invoice",
    usageCostUnverified:
      metadata?.usageCostUnverified === true ||
      truncated ||
      steps.length === 0 ||
      steps.some((s) => s.costUnverified) ||
      (known.length > 0 &&
        safeCount(known.reduce((a, b) => a + b, 0)) === null),
  };
}
export function validateSnapExecutionObservation(
  value: unknown,
): SnapExecutionObservation | null {
  const parsed = observationSchema.safeParse(value);
  if (!parsed.success) return null;
  const o = parsed.data;
  const known = o.steps.flatMap((s) =>
    s.estimatedCostMicros === null ? [] : [s.estimatedCostMicros],
  );
  const sum = known.length ? safeCount(known.reduce((a, b) => a + b, 0)) : null;
  if (
    o.stepCount < o.steps.length ||
    o.truncated !== (o.stepCount !== o.steps.length) ||
    o.knownEstimateSubtotalMicros !== sum ||
    (!o.usageCostUnverified &&
      (o.truncated ||
        o.steps.length === 0 ||
        o.steps.some((s) => s.costUnverified) ||
        (known.length > 0 && sum === null)))
  )
    return null;
  const seen = new Set<number>();
  for (const s of o.steps) {
    if (
      s.stepNumber === 0 ||
      seen.has(s.stepNumber) ||
      s.modelIdentityBasis !==
        (s.modelId === null ? "unknown" : "sdk_report_or_admitted_fallback") ||
      s.cacheReadState !==
        (s.cacheReadTokens === null
          ? "unknown"
          : s.cacheReadTokens === 0
            ? "zero_observed"
            : "positive_observed") ||
      (s.cacheReadTokens !== null &&
        (s.inputTokens === null || s.cacheReadTokens > s.inputTokens)) ||
      (s.cacheWriteTokens !== null &&
        (s.inputTokens === null ||
          s.cacheWriteTokens > s.inputTokens - (s.cacheReadTokens ?? 0))) ||
      (!s.costUnverified &&
        (s.estimatedCostMicros === null ||
          s.inputTokens === null ||
          s.outputTokens === null))
    )
      return null;
    seen.add(s.stepNumber);
  }
  return o;
}
