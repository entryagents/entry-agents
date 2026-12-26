import { describe, expect, test } from "bun:test";
import {
  classifyTurnCompletion,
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
    expect(
      classifyTurnCompletion({ ...healthy, terminalText: " \n " }),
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
      expect(
        classifyTurnCompletion({ ...healthy, explicitCause: cause }),
      ).toBe("incomplete");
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
      expect(
        classifyTurnCompletion({ ...healthy, terminalText }),
      ).toBe("incomplete");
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
