import { describe, expect, test } from "bun:test";
import {
  canChainQueuedUserTurn,
  classifyTurnCompletion,
  hasUnsettledToolParts,
  resolveTerminalTelemetryRetryStopCause,
  resolveWorkflowStopCause,
} from "./workflow-telemetry-tracker";
import { extractReviewFinalText } from "../../lib/review/publishable-output";

const healthy = {
  finalFinishReason: "stop",
  terminalText: "The change is complete.",
  explicitCause: null,
  wasAborted: false,
  wasTimedOut: false,
  creditExhausted: false,
  windowExhausted: false,
  turnSpendCapped: false,
  exhaustedMaxSteps: false,
  hasPendingInteraction: false,
  hasUnsettledToolExecution: false,
} as const;

describe("terminal completion side-effect gate", () => {
  test("only clean stop with terminal text is success", () => {
    expect(classifyTurnCompletion(healthy)).toBe("succeeded");
    for (const reason of [
      "length",
      "content-filter",
      "error",
      "other",
      "tool-calls",
      undefined,
    ]) {
      expect(
        classifyTurnCompletion({ ...healthy, finalFinishReason: reason }),
      ).toBe("incomplete");
    }
    expect(classifyTurnCompletion({ ...healthy, terminalText: " \n " })).toBe(
      "incomplete",
    );
  });

  test("a verified current review submission is a terminal tool handoff, never a generic tool success", () => {
    const typed = {
      ...healthy,
      finalFinishReason: "tool-calls",
      verifiedReviewSubmission: true,
    };
    expect(classifyTurnCompletion(typed)).toBe("succeeded");
    expect(
      resolveWorkflowStopCause({ ...typed, completionOutcome: "succeeded" }),
    ).toBe("completed");
    for (const flag of [
      "wasAborted",
      "wasTimedOut",
      "creditExhausted",
      "windowExhausted",
      "turnSpendCapped",
      "exhaustedMaxSteps",
      "hasUnsettledToolExecution",
    ] as const) {
      expect(classifyTurnCompletion({ ...typed, [flag]: true })).toBe(
        "incomplete",
      );
    }
    expect(
      classifyTurnCompletion({ ...typed, hasPendingInteraction: true }),
    ).toBe("waiting");
    expect(
      classifyTurnCompletion({ ...typed, finalFinishReason: "length" }),
    ).toBe("incomplete");
    expect(classifyTurnCompletion({ ...typed, terminalText: "" })).toBe(
      "incomplete",
    );
    expect(
      classifyTurnCompletion({ ...typed, verifiedReviewSubmission: false }),
    ).toBe("incomplete");
  });

  test("all resource stops and loop guards defeat an apparent stop result", () => {
    for (const flag of [
      "wasAborted",
      "wasTimedOut",
      "creditExhausted",
      "windowExhausted",
      "turnSpendCapped",
      "exhaustedMaxSteps",
    ] as const) {
      expect(classifyTurnCompletion({ ...healthy, [flag]: true })).toBe(
        "incomplete",
      );
    }
    for (const cause of [
      "zero_progress",
      "loop_guard",
      "identical_tool_loop",
    ] as const) {
      expect(classifyTurnCompletion({ ...healthy, explicitCause: cause })).toBe(
        "incomplete",
      );
    }
  });

  test("paused approval is neither success nor a generic failure", () => {
    const waiting = classifyTurnCompletion({
      ...healthy,
      hasPendingInteraction: true,
    });
    expect(waiting).toBe("waiting");
    expect(
      resolveWorkflowStopCause({
        completionOutcome: waiting,
        finalFinishReason: "stop",
      }),
    ).toBe("approval_waiting");
  });

  test("earlier progress, reasoning, unfinished tool or streaming text never proves completion", () => {
    const earlier = [
      { type: "step-start" },
      { type: "text", text: "Done!", state: "done" },
      { type: "step-start" },
    ];
    for (const part of [
      { type: "reasoning", text: "thinking" },
      { type: "text", text: "Done!", state: "streaming" },
      { type: "tool-bash", state: "input-available" },
    ]) {
      const terminalText = extractReviewFinalText([...earlier, part]);
      expect(classifyTurnCompletion({ ...healthy, terminalText })).toBe(
        "incomplete",
      );
    }
    expect(
      classifyTurnCompletion({
        ...healthy,
        terminalText: extractReviewFinalText([
          ...earlier,
          { type: "text", text: "Done!", state: "done" },
        ]),
      }),
    ).toBe("succeeded");
  });

  test("queued user prompts continue only after a known terminal state and no pending tools", () => {
    const queue = { ...healthy, isManagedAutomatedRun: false };
    for (const finalFinishReason of ["stop", "length", "content-filter"]) {
      expect(canChainQueuedUserTurn({ ...queue, finalFinishReason })).toBe(
        true,
      );
    }
    for (const finalFinishReason of [
      undefined,
      "error",
      "other",
      "tool-calls",
    ]) {
      expect(canChainQueuedUserTurn({ ...queue, finalFinishReason })).toBe(
        false,
      );
    }
    for (const flag of [
      "hasPendingInteraction",
      "hasUnsettledToolExecution",
      "wasAborted",
      "wasTimedOut",
      "creditExhausted",
      "windowExhausted",
      "turnSpendCapped",
      "exhaustedMaxSteps",
      "isManagedAutomatedRun",
    ] as const) {
      expect(canChainQueuedUserTurn({ ...queue, [flag]: true })).toBe(false);
    }
    expect(
      canChainQueuedUserTurn({ ...queue, explicitCause: "loop_guard" }),
    ).toBe(false);
    for (const state of [
      "input-streaming",
      "input-available",
      "approval-requested",
      "approval-responded",
      undefined,
    ]) {
      const parts = [{ type: "tool-bash", state }];
      expect(hasUnsettledToolParts(parts)).toBe(true);
      expect(
        canChainQueuedUserTurn({
          ...queue,
          hasUnsettledToolExecution: hasUnsettledToolParts(parts),
        }),
      ).toBe(false);
      expect(
        classifyTurnCompletion({
          ...healthy,
          hasUnsettledToolExecution: hasUnsettledToolParts(parts),
        }),
      ).toBe("incomplete");
    }
    for (const state of ["output-available", "output-error", "output-denied"]) {
      expect(hasUnsettledToolParts([{ type: "tool-bash", state }])).toBe(false);
    }
  });

  test("terminal telemetry retry preserves semantic stop causes including resource exhaustion", () => {
    for (const resolvedCause of [
      "spend_capped",
      "credit_exhausted",
      "window_exhausted",
      "approval_waiting",
      "zero_progress",
      "loop_guard",
      "error",
      "max_steps",
    ] as const) {
      expect(
        resolveTerminalTelemetryRetryStopCause({
          resolvedCause,
          terminalFailed: resolvedCause === "max_steps",
          unexpectedFailure: false,
        }),
      ).toBe(resolvedCause);
    }
    expect(
      resolveTerminalTelemetryRetryStopCause({
        resolvedCause: "stop",
        terminalFailed: false,
        unexpectedFailure: false,
      }),
    ).toBe("stop");
    expect(
      resolveTerminalTelemetryRetryStopCause({
        resolvedCause: "stop",
        terminalFailed: true,
        unexpectedFailure: true,
      }),
    ).toBe("error");
    expect(
      resolveTerminalTelemetryRetryStopCause({
        terminalFailed: true,
        unexpectedFailure: true,
      }),
    ).toBe("error");
  });

  test("non-success telemetry is not counted as completed", () => {
    for (const reason of ["length", "content-filter", "error", "other"]) {
      expect(resolveWorkflowStopCause({ finalFinishReason: reason })).toBe(
        "error",
      );
    }
    expect(
      resolveWorkflowStopCause({
        finalFinishReason: "stop",
        completionOutcome: "incomplete",
      }),
    ).toBe("error");
    expect(
      resolveWorkflowStopCause({
        finalFinishReason: "stop",
        completionOutcome: "succeeded",
      }),
    ).toBe("stop");
  });
});
