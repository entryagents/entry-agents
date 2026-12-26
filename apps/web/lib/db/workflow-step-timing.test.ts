import { expect, test } from "bun:test";
import { aggregateWorkflowStepTimings } from "./workflow-step-timing";

test("retains total attempted work and final status for a retry sharing a logical step number", () => {
  const first = {
    stepNumber: 1,
    startedAt: "2026-12-17T16:11:25.000Z",
    finishedAt: "2026-12-17T16:11:26.000Z",
    durationMs: 1000,
    finishReason: "error",
    rawFinishReason: "AI_NoOutputGeneratedError",
  };
  const retry = {
    ...first,
    startedAt: "2026-12-17T16:12:26.000Z",
    finishedAt: "2026-12-17T16:12:28.000Z",
    durationMs: 2000,
    finishReason: "stop",
    rawFinishReason: "stop",
  };
  const next = { ...retry, stepNumber: 2 };
  expect(aggregateWorkflowStepTimings([first, retry, next])).toEqual([
    { ...retry, startedAt: first.startedAt, durationMs: 3000 },
    next,
  ]);
});
