import { describe, expect, test } from "bun:test";
import {
  classifyPromptComplexityWithScaleDown,
  isScaleDownConfigured,
  scaleDownClassify,
  scaleDownCompress,
  scaleDownSummarize,
} from "./scaledown";

describe("ScaleDown client", () => {
  test("isScaleDownConfigured detects SCALEDOWN_API_KEY", () => {
    expect(isScaleDownConfigured({})).toBe(false);
    expect(isScaleDownConfigured({ SCALEDOWN_API_KEY: "   " })).toBe(false);
    expect(isScaleDownConfigured({ SCALEDOWN_API_KEY: "sd_test_key" })).toBe(
      true,
    );
  });

  test("scaleDownCompress skips short context and returns compressed prompt on success", async () => {
    const shortRes = await scaleDownCompress({
      context: "too short",
      prompt: "keep errors",
      apiKey: "sd_test_key",
      fetchImpl: async () => {
        throw new Error("should not be called");
      },
    });
    expect(shortRes).toBeNull();

    const longContext = "log line\n".repeat(700);
    let capturedUrl = "";
    let capturedKey = "";
    const res = await scaleDownCompress({
      context: longContext,
      prompt: "preserve errors",
      apiKey: "sd_test_key",
      fetchImpl: async (input, init) => {
        capturedUrl = String(input);
        const headers = init?.headers as Record<string, string> | undefined;
        capturedKey = headers?.["x-api-key"] ?? "";
        return new Response(
          JSON.stringify({
            successful: true,
            results: {
              compressed_prompt: "Error: connection refused on port 5432",
              original_prompt_tokens: 1500,
              compressed_prompt_tokens: 120,
              compression_ratio: 0.92,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    expect(capturedUrl).toBe("https://api.scaledown.xyz/compress/raw/");
    expect(capturedKey).toBe("sd_test_key");
    expect(res).toEqual({
      compressedText: "Error: connection refused on port 5432",
      originalTokens: 1500,
      compressedTokens: 120,
      compressionRatio: 0.92,
    });
  });

  test("scaleDownSummarize calls /v1/chat/completions with model=summarize and falls back cleanly on error", async () => {
    let capturedBody = "";
    const summary = await scaleDownSummarize({
      text: "Long conversation digest...",
      instructions: "Keep file paths verbatim.",
      maxTokens: 1200,
      apiKey: "sd_test_key",
      fetchImpl: async (_input, init) => {
        capturedBody = String(init?.body ?? "");
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "## Handoff\nEdited app.ts" } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    expect(JSON.parse(capturedBody)).toMatchObject({
      model: "summarize",
      max_tokens: 1200,
    });
    expect(summary).toBe("## Handoff\nEdited app.ts");

    const failed = await scaleDownSummarize({
      text: "Long conversation digest...",
      apiKey: "sd_test_key",
      fetchImpl: async () => new Response("error", { status: 503 }),
    });
    expect(failed).toBeNull();
  });

  test("scaleDownClassify and classifyPromptComplexityWithScaleDown route fast vs planner", async () => {
    const classified = await classifyPromptComplexityWithScaleDown(
      "Refactor the billing workflow and add Drizzle migration",
      {
        apiKey: "sd_test_key",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              top_label: "planner",
              scores: { fast: 0.12, planner: 0.88 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      },
    );
    expect(classified).toBe("planner");

    const direct = await scaleDownClassify({
      text: "hi",
      labels: [{ name: "fast", rubric: "short greeting" }],
      apiKey: "sd_test_key",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            labels: [{ name: "fast", score: 0.96 }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    expect(direct?.topLabel).toBe("fast");
    expect(direct?.scores.fast).toBe(0.96);
  });
});
