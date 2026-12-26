import type { WorkflowRunStepTiming } from "./workflow-runs";

/**
 * Retries share one logical step number and one DB row. Sum attempt time,
 * retain the first start and final outcome rather than silently discarding
 * every attempt after the first unique-key collision. The start/finish span
 * includes durable wait time; durationMs is total active step time.
 */
export function aggregateWorkflowStepTimings(
  timings: readonly WorkflowRunStepTiming[],
): WorkflowRunStepTiming[] {
  const result = new Map<number, WorkflowRunStepTiming>();
  for (const timing of timings) {
    const prior = result.get(timing.stepNumber);
    if (!prior) {
      result.set(timing.stepNumber, { ...timing });
      continue;
    }
    const latest = timing.finishedAt >= prior.finishedAt ? timing : prior;
    result.set(timing.stepNumber, {
      ...latest,
      startedAt:
        timing.startedAt < prior.startedAt ? timing.startedAt : prior.startedAt,
      durationMs: prior.durationMs + timing.durationMs,
    });
  }
  return [...result.values()];
}
