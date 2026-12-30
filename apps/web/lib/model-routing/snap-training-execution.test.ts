import { expect, test } from "bun:test";
import {
  projectSnapExecutionObservation,
  validateSnapExecutionObservation,
  SNAP_EXECUTION_MAX_STEPS,
} from "./snap-training-execution";
import type { WebAgentStepCostBreakdown } from "@/app/types";
function step(n: number): WebAgentStepCostBreakdown {
  return {
    stepNumber: n,
    modelId: "fixture/model",
    finishReason: "stop",
    usage: {
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
      cachedInputTokens: 0,
      inputTokenDetails: {
        noCacheTokens: undefined,
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
      },
      outputTokenDetails: { textTokens: 10, reasoningTokens: 0 },
    },
    cost: 0.001,
  };
}
test("only observed known input, cache detail and opaque actual route are retained; legacy default zero stays unknown", () => {
  const first = step(1);
  first.toolCallNames = ["private-tool"];
  first.rawFinishReason = "raw-private-provider";
  const second = step(2);
  second.usage!.inputTokenDetails = {
    noCacheTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  second.gatewayRouteEvidence = {
    routeIdentity: "gre1_route_" + "a".repeat(64),
    revision: "gre1_rev_" + "b".repeat(64),
    tariffIdentity: "gre1_tariff_" + "c".repeat(64),
  };
  const third = step(3);
  third.usage!.inputTokenDetails = {
    noCacheTokens: 20,
    cacheReadTokens: 80,
    cacheWriteTokens: 0,
  };
  third.cost = undefined;
  third.usageCostUnverified = true;
  third.gatewayRouteEvidence = {
    routeIdentity: "bad!",
    revision: "bad",
    tariffIdentity: "bad",
  };
  const o = projectSnapExecutionObservation("interrupted", {
    stepBreakdown: [first, second, third],
  });
  expect(o.steps.map((s) => s.cacheReadState)).toEqual([
    "unknown",
    "zero_observed",
    "positive_observed",
  ]);
  expect(o.steps[0]?.cacheReadTokens).toBeNull();
  expect(o.steps[0]?.modelIdentityBasis).toBe(
    "sdk_report_or_admitted_fallback",
  );
  expect(
    projectSnapExecutionObservation("finished", {
      stepBreakdown: [{ ...step(1), modelId: undefined }],
    }).steps[0]?.modelIdentityBasis,
  ).toBe("unknown");
  expect(o.steps[2]?.route).toBeNull();
  expect(o.steps[1]?.route).toEqual(second.gatewayRouteEvidence);
  expect(o.knownEstimateSubtotalMicros).toBe(2000);
  expect(o.usageCostUnverified).toBe(true);
  expect(validateSnapExecutionObservation(o)).toEqual(o);
  expect(JSON.stringify(o)).not.toContain("private");
  expect(validateSnapExecutionObservation({ ...o, unknown: "raw" })).toBeNull();
  expect(
    validateSnapExecutionObservation({
      ...o,
      knownEstimateSubtotalMicros: 999,
    }),
  ).toBeNull();
});
test("duplicates and large source histories do not overcount or generate unbounded evidence", () => {
  const o = projectSnapExecutionObservation("finished", {
    stepBreakdown: Array.from({ length: 1000 }, (_, i) => step(i < 2 ? 1 : i)),
  });
  expect(o.stepCount).toBe(1000);
  expect(o.steps.length).toBeLessThanOrEqual(SNAP_EXECUTION_MAX_STEPS);
  expect(o.truncated).toBe(true);
  expect(o.knownEstimateSubtotalMicros).toBe(o.steps.length * 1000);
  expect(o.usageCostUnverified).toBe(true);
  expect(validateSnapExecutionObservation(o)).toEqual(o);
  const empty = projectSnapExecutionObservation("failed", undefined);
  expect(empty.knownEstimateSubtotalMicros).toBeNull();
  expect(empty.usageCostUnverified).toBe(true);
  expect(validateSnapExecutionObservation(empty)).toEqual(empty);
});
