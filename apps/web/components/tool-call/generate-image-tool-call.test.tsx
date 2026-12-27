import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { WebAgentUIToolPart } from "@/app/types";
import { ToolCall } from "./tool-call";

const internalError = "FIXTURE_ONLY_IMAGE_GEN_INTERNAL_ERROR";
const input = { prompt: "Fixture image", aspectRatio: "1:1" };
const forms = [
  { type: "tool-generate_image" as const },
  { type: "dynamic-tool" as const, toolName: "generate_image" },
];

function render(part: Record<string, unknown>, isStreaming = false) {
  return renderToStaticMarkup(
    <ToolCall
      part={{ toolCallId: "fixture", input, ...part } as WebAgentUIToolPart}
      isStreaming={isStreaming}
    />,
  );
}

describe("image generation tool presentation", () => {
  for (const form of forms) {
    test(`${form.type} never exposes a persisted SDK error or expandable raw details`, () => {
      const html = render({
        ...form,
        state: "output-error",
        errorText: internalError,
      });
      expect(html).toContain("Image generation failed");
      expect(html).toContain("Image generation is temporarily unavailable.");
      expect(html).not.toContain(internalError);
      // Generic ToolLayout expands failed tool details on click. Image failures
      // must use the dedicated renderer, not hide raw errors in that accordion.
      expect(html).not.toContain("aria-expanded=");
    });

    test(`${form.type} hides a historical failed provider result`, () => {
      const html = render({
        ...form,
        state: "output-available",
        output: { success: false, error: internalError },
      });
      expect(html).toContain("Image generation is temporarily unavailable.");
      expect(html).not.toContain(internalError);
    });

    test(`${form.type} still displays a successful image`, () => {
      const url = "https://fixture.invalid/generated.png";
      const html = render({
        ...form,
        state: "output-available",
        output: { success: true, url, ...input },
      });
      expect(html).toContain("Generated image");
      expect(html).toContain("<img");
      expect(html).toContain(url);
      expect(html).not.toContain("temporarily unavailable");
    });

    test(`${form.type} still displays generation progress`, () => {
      const html = render({ ...form, state: "input-available" }, true);
      expect(html).toContain("Generating image");
      expect(html).toContain(input.prompt);
      expect(html).not.toContain("temporarily unavailable");
    });
  }
});
