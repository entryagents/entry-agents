import { asSchema } from "ai";
import { describe, expect, test } from "bun:test";
import {
  configuredGenerateImageTool,
  generateImageTool,
} from "./generate-image";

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
    expect("error" in result && result.error).toContain(
      "temporarily unavailable",
    );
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
              throw new Error(
                "IMAGE_GEN_API_KEY=fixture-secret https://provider/private",
              );
            },
          },
        },
      },
    );

    expect(result).toEqual({
      success: false,
      prompt: "Test error handling",
      aspectRatio: "1:1",
      error:
        "Image generation is temporarily unavailable. Please try again later.",
    });
  });
});

const tile = {
  url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=",
  mimeType: "image/png",
  base64:
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=",
};

// Exercise the actual AI SDK schema default before invoking the real tool.
async function parseImageInput(input: Record<string, unknown>) {
  const parsed = await asSchema(generateImageTool.inputSchema).validate!(input);
  if (!parsed.success) throw parsed.error;
  return parsed.value;
}

test.each([{}, { saveToWorkspace: false }, { filename: "tile.png" }])(
  "inline-only image input %j never demands a sandbox",
  async (input) => {
    let workspaceDemands = 0;
    let generations = 0;
    const parsed = await parseImageInput({ prompt: "Color tile", ...input });
    const result = await exec(parsed, {
      toolCallId: "inline",
      messages: [],
      experimental_context: {
        model: "fixture",
        generateImage: {
          generate: async () => {
            generations++;
            return tile;
          },
        },
        sandboxLifecycleHooks: {
          beforeCommand: async () => {
            workspaceDemands++;
            throw new Error("Fixture workspace unavailable");
          },
        },
      },
    });
    expect(result).toMatchObject({
      success: true,
      url: tile.url,
      filePath: null,
    });
    expect(generations).toBe(1);
    expect(workspaceDemands).toBe(0);
    expect(parsed.saveToWorkspace).toBe(false);
  },
);

test("explicit workspace save writes only to the intended path and preserves inline output", async () => {
  const writes: { path: string; bytes: string }[] = [];
  const result = await exec(
    await parseImageInput({
      prompt: "Color tile",
      filename: "tile.png",
      saveToWorkspace: true,
    }),
    {
      toolCallId: "save",
      messages: [],
      experimental_context: {
        model: "fixture",
        generateImage: { generate: async () => tile },
        sandbox: {
          workingDirectory: "/fixture",
          stat: () => ({}),
          writeFileBuffer: async (path: string, bytes: Buffer) => {
            writes.push({ path, bytes: bytes.toString("base64") });
          },
        },
      },
    },
  );
  expect(result).toMatchObject({
    success: true,
    url: tile.url,
    filePath: ".entry-images/tile.png",
  });
  expect(writes).toEqual([
    { path: "/fixture/.entry-images/tile.png", bytes: tile.base64 },
  ]);
});

test("explicit workspace save may demand a workspace, but failure still returns the one generated image", async () => {
  let workspaceDemands = 0;
  let generations = 0;
  const result = await exec(
    await parseImageInput({ prompt: "Color tile", saveToWorkspace: true }),
    {
      toolCallId: "save-failed",
      messages: [],
      experimental_context: {
        model: "fixture",
        generateImage: {
          generate: async () => {
            generations++;
            return tile;
          },
        },
        sandboxLifecycleHooks: {
          beforeCommand: async () => {
            workspaceDemands++;
            throw new Error("Fixture workspace unavailable");
          },
        },
      },
    },
  );
  expect(result).toMatchObject({
    success: true,
    url: tile.url,
    filePath: null,
  });
  expect(workspaceDemands).toBe(1);
  expect(generations).toBe(1);
});

test("explicit quality reaches the selected image host; verified actual price, quality and size are shown", async () => {
  let quality: string | undefined;
  const result = await exec(
    {
      prompt: "synthetic fixture",
      aspectRatio: "1:1",
      quality: "high",
      saveToWorkspace: false,
    },
    {
      toolCallId: "quality-fixture",
      messages: [],
      experimental_context: {
        generateImage: {
          generate: async (params: { quality?: string }) => {
            quality = params.quality;
            return {
              url: "/api/media/generated-images/fixture",
              mimeType: "image/png",
              model: "fixture",
              quality: "high",
              size: "1024x1024",
              costUsd: 0.107,
            };
          },
        },
      },
    },
  );
  expect(quality).toBe("high");
  expect(result).toMatchObject({
    success: true,
    model: "fixture",
    quality: "high",
    size: "1024x1024",
    costUsd: 0.107,
  });
});

test("configured tool rejects injected quality or model instead of stripping and generating another choice", async () => {
  expect(configuredGenerateImageTool().description).toContain(
    "instead of generating with the default",
  );
  expect(configuredGenerateImageTool(["low", "high"]).description).toContain(
    "Never replace an explicitly requested unavailable quality",
  );
  for (const [qualities, input] of [
    [undefined, { quality: "high" }],
    [["low", "high"], { quality: "medium" }],
    [undefined, { modelId: "other" }],
    [["low", "high"], { modelId: "other" }],
  ] as const) {
    const schema = asSchema(configuredGenerateImageTool(qualities).inputSchema);
    const parsed = await schema.validate!({ prompt: "Fixture", ...input });
    expect(parsed.success).toBe(false);
  }
  const schema = asSchema(
    configuredGenerateImageTool(["low", "high"]).inputSchema,
  );
  expect(
    (await schema.validate!({ prompt: "Fixture", quality: "high" })).success,
  ).toBe(true);
});
