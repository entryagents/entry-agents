import { tool } from "ai";
import { z } from "zod";
import { extractWebPages } from "./web-extract-core";

export const webExtractInputSchema = z.object({
  urls: z.array(z.string().url()).min(1).max(5),
  maxCharsPerPage: z.number().int().min(400).max(4000).default(2000),
});

export type WebExtractInput = z.infer<typeof webExtractInputSchema>;

export const webExtractTool = tool({
  description:
    "Parallel sandbox-free batch web extractor. Fetches up to 5 URLs with bounded concurrency, strips boilerplate/scripts, and returns compact clean excerpts strictly bounded to protect context.",
  inputSchema: webExtractInputSchema,
  execute: async ({ urls, maxCharsPerPage }, { abortSignal }) =>
    extractWebPages(urls, maxCharsPerPage, abortSignal),
  toModelOutput: ({ output }) => ({
    type: "text" as const,
    value: JSON.stringify(output).slice(0, 12_000),
  }),
});
