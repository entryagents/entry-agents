import { describe, expect, test } from "bun:test";
import { generateImageTool } from "./generate-image";

const exec = generateImageTool.execute as NonNullable<
  typeof generateImageTool.execute
>;

describe("generateImageTool", () => {
  test("returns a clear error when generateImage context is absent", async () => {
    const result = await exec(
      {
        prompt: "Minimalist cloud icon",
        aspectRatio: "1:1",
        saveToWorkspace: false,
      },
      {
        toolCallId: "tc-1",
        messages: [],
        experimental_context: {},
      },
    );

    expect(result).toMatchObject({
      success: false,
      prompt: "Minimalist cloud icon",
      aspectRatio: "1:1",
    });
    expect("error" in result && result.error).toContain("not configured");
  });

  test("returns generated image metadata when host service succeeds", async () => {
    const result = await exec(
      {
        prompt: "Dark mode dashboard hero illustration",
        aspectRatio: "16:9",
        saveToWorkspace: false,
      },
      {
        toolCallId: "tc-2",
        messages: [],
        experimental_context: {
          generateImage: {
            generate: async () => ({
              url: "https://blob.vercel-storage.com/generated-images/hero.png",
              mimeType: "image/png",
              revisedPrompt: "A crisp dark mode dashboard hero illustration",
              model: "gpt-image-1",
              base64: null,
            }),
          },
        },
      },
    );

    expect(result).toEqual({
      success: true,
      url: "https://blob.vercel-storage.com/generated-images/hero.png",
      mimeType: "image/png",
      prompt: "Dark mode dashboard hero illustration",
      revisedPrompt: "A crisp dark mode dashboard hero illustration",
      aspectRatio: "16:9",
      model: "gpt-image-1",
      filePath: null,
    });
  });

  test("surfaces provider errors without throwing", async () => {
    const result = await exec(
      {
        prompt: "Test error handling",
        aspectRatio: "1:1",
        saveToWorkspace: false,
      },
      {
        toolCallId: "tc-3",
        messages: [],
        experimental_context: {
          generateImage: {
            generate: async () => {
              throw new Error("Image model not enabled on gateway");
            },
          },
        },
      },
    );

    expect(result).toEqual({
      success: false,
      prompt: "Test error handling",
      aspectRatio: "1:1",
      error: "Image model not enabled on gateway",
    });
  });
});
