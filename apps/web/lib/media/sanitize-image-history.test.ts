import { expect, test } from "bun:test";
import { sanitizeFailedImageToolHistory } from "./sanitize-image-history";
import type { WebAgentUIMessage } from "@/app/types";

test("legacy static and dynamic failed image tool parts are sanitized only for outbound projection", () => {
  const input = {
    id: "fixture",
    role: "assistant",
    parts: [
      {
        type: "tool-generate_image",
        toolCallId: "one",
        state: "output-error",
        errorText: "secret-key-a",
      },
      {
        type: "dynamic-tool",
        toolName: "generate_image",
        toolCallId: "two",
        state: "output-available",
        output: {
          success: false,
          error: "secret-key-b",
          detail: "secret-key-c",
        },
      },
      {
        type: "tool-generate_image",
        toolCallId: "three",
        state: "output-available",
        output: { success: true, url: "data:image/png;base64,abc" },
      },
      {
        type: "tool-generate_image",
        toolCallId: "incomplete",
        state: "output-available",
        output: { success: true, error: "secret-key-incomplete" },
      },
      {
        type: "dynamic-tool",
        toolName: "other",
        toolCallId: "four",
        state: "output-error",
        errorText: "other error",
      },
    ],
  } as unknown as WebAgentUIMessage;
  const projected = sanitizeFailedImageToolHistory(input);
  expect(JSON.stringify(projected)).not.toContain("secret-key");
  expect(JSON.stringify(input)).toContain("secret-key-a");
  expect(projected.parts[2]).toBe(input.parts[2]);
  expect(projected.parts[4]).toBe(input.parts[4]);
  expect(projected.parts[3]).toMatchObject({
    toolCallId: "incomplete",
    output: { success: false },
  });
  expect(projected.parts[0]).toMatchObject({
    toolCallId: "one",
    state: "output-error",
  });
  expect(projected.parts[1]).toMatchObject({
    toolCallId: "two",
    state: "output-available",
    output: { success: false },
  });
});
