import { expect, test } from "bun:test";
import {
  canRecoverCompletedStep,
  reconstructStepModelMessages,
} from "./reconstruct-step-model-messages";

for (const state of ["output-available", "output-error"]) {
  for (const input of [undefined, null, {}, 0, false, "", { action: "read" }]) {
    test(`recovery requires known tool input (${state}, ${JSON.stringify(input)})`, () => {
      const result = reconstructStepModelMessages({
        streamedTextOrder: ["t"],
        streamedTextById: new Map([["t", "Partial progress"]]),
        liveStepToolOrder: ["call"],
        liveStepToolParts: new Map([
          [
            "call",
            {
              type: "tool-fixture",
              state,
              input,
              output: "fixture output",
              errorText: "fixture error",
            },
          ],
        ]),
      });
      expect(result.completedToolCount).toBe(input === undefined ? 0 : 1);
      expect(result.messages[0]).toMatchObject({
        role: "assistant",
        content:
          input === undefined
            ? [{ type: "text", text: "Partial progress" }]
            : [
                { type: "text", text: "Partial progress" },
                {
                  type: "tool-call",
                  toolCallId: "call",
                  toolName: "fixture",
                  input,
                },
              ],
      });
      expect(result.messages).toHaveLength(input === undefined ? 1 : 2);
      expect(
        canRecoverCompletedStep({
          metadataUnconfirmed: false,
          stepFinished: true,
          inStreamError: false,
          rawStreamError: false,
          finishReason: "tool-calls",
          visibleText: true,
          mayHaveExecutedTool: true,
          completedToolCount: result.completedToolCount,
          liveToolCount: 1,
        }),
      ).toBe(input !== undefined);
    });
  }
}
