import { tool } from "ai";
import * as path from "path";
import { z } from "zod";
import type { AgentContext, GenerateImageAspectRatio } from "../types";
import { getSandbox, toDisplayPath } from "./utils";

const ASPECT_RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4"] as const;

const generateImageInputSchema = z.object({
  prompt: z
    .string()
    .min(1)
    .max(2000)
    .describe(
      "Detailed visual description of the image to generate (subject, style, composition, lighting, colors).",
    ),
  aspectRatio: z
    .enum(ASPECT_RATIOS)
    .optional()
    .default("1:1")
    .describe("Aspect ratio of the generated image (default '1:1')."),
  quality: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,32}$/)
    .optional()
    .describe(
      "Quality supported by the user's selected image model (e.g. low, medium, high). Omit to use its configured default. Unsupported quality cannot be substituted.",
    ),
  filename: z
    .string()
    .max(120)
    .optional()
    .describe(
      "Optional filename (without directory, e.g. 'hero-banner.png') when saving to the workspace.",
    ),
  saveToWorkspace: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "Default false: display the image inline without requesting a workspace. Set true explicitly only when the task needs the PNG saved under .entry-images/<filename>; this can start a workspace.",
    ),
});

export type GenerateImageToolInput = z.infer<typeof generateImageInputSchema>;

export interface GenerateImageToolOutput {
  success: boolean;
  url?: string;
  mimeType?: string;
  prompt: string;
  revisedPrompt?: string | null;
  aspectRatio: GenerateImageAspectRatio;
  model?: string | null;
  filePath?: string | null;
  costUsd?: number;
  size?: string;
  quality?: string;
  error?: string;
}

function sanitizeFilename(raw: string | undefined, prompt: string): string {
  const base = (raw?.trim() || prompt.slice(0, 48))
    .toLowerCase()
    .replace(/\.png$/i, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${base || "generated-image"}.png`;
}

export const generateImageTool = tool({
  description:
    "Generate a high-quality raster image (illustration, hero visual, icon, UI asset, or photo) from a text prompt and display it inline in the chat. No workspace is requested by default. Set saveToWorkspace=true only when the task needs a PNG file under .entry-images/ for use in code. Managed image generation may consume image credit. If generation fails, do not retry automatically.",
  inputSchema: generateImageInputSchema,
  execute: async (
    { prompt, aspectRatio, quality, filename, saveToWorkspace },
    { experimental_context, toolCallId, abortSignal },
  ): Promise<GenerateImageToolOutput> => {
    const ctx = experimental_context as AgentContext | undefined;
    if (!ctx?.generateImage) {
      return {
        success: false,
        prompt,
        aspectRatio,
        error:
          "Image generation is temporarily unavailable. Please try again later.",
      };
    }

    try {
      const result = await ctx.generateImage.generate({
        prompt,
        aspectRatio,
        ...(quality !== undefined ? { quality } : {}),
        filename,
        toolCallId,
        signal: abortSignal,
      });

      let filePath: string | null = null;
      if (saveToWorkspace === true && result.base64) {
        try {
          const sandbox = await getSandbox(
            experimental_context,
            "generate_image",
          );
          const workingDirectory = sandbox.workingDirectory;
          const safeName = sanitizeFilename(filename, prompt);
          const targetPath = path.posix.join(
            workingDirectory,
            ".entry-images",
            safeName,
          );
          await sandbox.writeFileBuffer(
            targetPath,
            Buffer.from(result.base64, "base64"),
          );
          filePath = toDisplayPath(targetPath, workingDirectory);
        } catch {
          // Saving to workspace is best-effort; inline display still succeeds.
          filePath = null;
        }
      }

      return {
        success: true,
        url: result.url,
        mimeType: result.mimeType,
        prompt,
        revisedPrompt: result.revisedPrompt ?? null,
        aspectRatio,
        model: result.model ?? null,
        filePath,
        ...(typeof result.size === "string" &&
        /^[1-9][0-9]{0,3}x[1-9][0-9]{0,3}$/.test(result.size)
          ? { size: result.size }
          : {}),
        ...(typeof result.quality === "string" &&
        /^[A-Za-z0-9_-]{1,32}$/.test(result.quality)
          ? { quality: result.quality }
          : {}),
        ...(typeof result.costUsd === "number" &&
        Number.isFinite(result.costUsd) &&
        result.costUsd > 0
          ? { costUsd: result.costUsd }
          : {}),
      };
    } catch {
      return {
        success: false,
        prompt,
        aspectRatio,
        error:
          "Image generation is temporarily unavailable. Please try again later.",
      };
    }
  },
});

// Only an app-owned context which proves supported qualities may advertise
// that choice. Legacy providers keep their original no-quality tool contract.
export function configuredGenerateImageTool(qualities?: readonly string[]) {
  const available = [...new Set(qualities)].filter((value) =>
    /^[A-Za-z0-9_-]{1,32}$/.test(value),
  );
  const inputSchema = available.length
    ? generateImageInputSchema.extend({
        quality: z
          .enum(available as [string, ...string[]])
          .optional()
          .describe(
            "Choose an available quality. Omit to use the selected image model's default.",
          ),
      })
    : generateImageInputSchema.omit({ quality: true });
  return {
    ...generateImageTool,
    description:
      generateImageTool.description +
      (available.length
        ? " Only the listed qualities are supported. Never replace an explicitly requested unavailable quality with another setting."
        : " The configured image model has no adjustable quality. If the user requests a particular quality, explain it is unavailable instead of generating with the default."),
    inputSchema: inputSchema.strict(),
  };
}
