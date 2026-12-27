import { expect, test } from "bun:test";
import {
  createAgentPhaseClock,
  mergeAgentPhaseTiming,
} from "./agent-phase-timing";
import { WorkflowTelemetryTracker } from "@/app/workflows/workflow-telemetry-tracker";

test("monotonic cumulative rounding partitions wall time including actual cleanup, even repeated model attempts", () => {
  let now = 0;
  const clock = createAgentPhaseClock(() => now);
  now = 1.2;
  clock.mark("catalog");
  now = 3.8;
  clock.mark("model_open");
  now = 7.3;
  clock.mark("stream_and_tools");
  now = 10;
  clock.mark("model_open");
  now = 12.6;
  clock.mark("persist_result");
  now = 15.5;
  clock.mark("cleanup_dependencies");
  now = 19.2;
  const sample = clock.finish();
  expect(sample).toEqual({
    version: 1,
    wallMs: 19,
    phases: {
      setup: 1,
      catalog: 3,
      model_open: 6,
      stream_and_tools: 3,
      persist_result: 3,
      cleanup_dependencies: 3,
    },
  });
  now = 200;
  expect(clock.finish()).toEqual(sample);
});

test("missing or malformed receipts stay unknown, valid samples aggregate without content", () => {
  expect(mergeAgentPhaseTiming(null, undefined)).toBeNull();
  expect(
    mergeAgentPhaseTiming(null, {
      version: 1,
      wallMs: 100,
      phases: { setup: 10 },
    }),
  ).toBeNull();
  const sample = {
    version: 1 as const,
    wallMs: 5,
    phases: { model_open: 2, cleanup_dependencies: 3 },
  };
  const first = mergeAgentPhaseTiming(null, sample);
  expect(mergeAgentPhaseTiming(first, sample)).toEqual({
    version: 1,
    wallMs: 10,
    measuredAttempts: 2,
    phases: { model_open: 4, cleanup_dependencies: 6 },
  });
  const tracker = new WorkflowTelemetryTracker({
    workflowRunId: "fixture",
    chatId: "fixture",
    sessionId: "fixture",
    userId: "fixture",
    segmentIndex: 0,
    startedAtMs: 0,
  });
  tracker.recordStep("runAgentStep", { isLlmStep: true });
  expect(
    tracker.snapshot({ finishReason: "stop", nowMs: 100 }).phaseTimingJson,
  ).toBeUndefined();
  tracker.recordAgentPhaseTiming(sample);
  tracker.recordAgentPhaseTiming(undefined);
  expect(
    tracker.snapshot({ finishReason: "stop", nowMs: 100 }).phaseTimingJson,
  ).toEqual(first ?? undefined);
});
