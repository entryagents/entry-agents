import { publicImagePageUrl, publicImageSourceUrl } from "../web-image-results";
import { tool } from "ai";
import { z } from "zod";
import {
  createSecretRedactor,
  type RuntimeSecret,
  type SecretRedactor,
} from "../lib/secret-redactor";

import {
  executeWebSearch,
  MAX_RESULTS,
  readWebSearchConfig,
} from "./web-search-provider";

const MAX_QUERIES = 3;

const searchObjectiveField = z
  .string()
  .optional()
  .describe(
    "Natural-language description of what you're trying to find out. Helps the search engine focus on relevant content.",
  );

// Single top-level object schema (required for native Anthropic/Google tool
// declarations, which reject anyOf/union at the root). Both fields are
// optional for wire compatibility; execute() (normalizeWebSearchQueries)
// enforces that at least one non-empty query is present, so callers using
// either queries[] or the singular query alias validate.
export const searchInputSchema = z
  .object({
    queries: z
      .array(z.string())
      .optional()
      .describe(
        "1-3 concise keyword search queries (3-6 words each). Provide 2-3 for best results. Extra queries beyond 3 are automatically trimmed.",
      ),
    query: z
      .string()
      .optional()
      .describe(
        "Single search query alias if not passing queries[] (normalized into queries[]).",
      ),
    objective: searchObjectiveField,
    mode: z
      .literal("images")
      .optional()
      .describe(
        "Set images only when the user specifically asks to find or see real web images. Omit for ordinary text search.",
      ),
  })
  .refine(
    (value) =>
      normalizeWebSearchQueries({ queries: value.queries, query: value.query })
        .length > 0,
    {
      message:
        "Provide at least one non-empty search query in queries[] (or a single query string).",
      path: ["queries"],
    },
  );

export function normalizeWebSearchQueries(input: {
  queries?: string[];
  query?: string;
}): string[] {
  const cleanedArray = Array.isArray(input.queries)
    ? input.queries
        .map((q) => (typeof q === "string" ? q.trim() : ""))
        .filter((q) => q.length > 0)
    : [];
  if (cleanedArray.length > 0) {
    return cleanedArray.slice(0, MAX_QUERIES);
  }
  const single = typeof input.query === "string" ? input.query.trim() : "";
  return single.length > 0 ? [single] : [];
}

const searchResultSchema = z.object({
  url: z.string(),
  title: z.string().nullable(),
  publish_date: z.string().nullable(),
  excerpts: z.array(z.string()),
});

const searchOutputSchema = z.union([
  z.object({
    success: z.literal(true),
    results: z.array(searchResultSchema),
    images: z
      .array(
        z.object({
          imageUrl: z.string(),
          sourcePageUrl: z.string(),
          sourceTitle: z.string(),
          alt: z.string().optional(),
        }),
      )
      .optional(),
  }),
  z.object({
    success: z.literal(false),
    error: z.string(),
  }),
]);

export const webSearchTool = tool({
  description: `Search the public web and get back ranked results with title, URL, publish date, and relevant excerpts.

USAGE:
- Search public information only; never include credentials, private repository contents or personal data.
- Use for anything needing current information, a documentation page, or research outside your training data.
- Provide 1-3 concise search queries (3-6 words each) and, ideally, an objective describing what you're trying to find.
- Returns up to ${MAX_RESULTS} ranked results with short excerpts -- read a result's full page with web_fetch or agent-browser if the excerpt isn't enough.
- When the user asks to see real web images, set mode: "images". Source-attributed image results appear in the chat gallery; do not re-embed image URLs as Markdown or replace missing images with generated ones. If no images are returned, explain that and give relevant source links.`,
  inputSchema: searchInputSchema,
  outputSchema: searchOutputSchema,
  toModelOutput: ({ output }) => {
    if (output.success && Array.isArray(output.images)) {
      // The UI tool receipt owns publisher image URLs and opt-in loading.
      // Keep them out of model context to avoid accidental Markdown re-embedding.
      const withoutUrl = (value: string | null) =>
        value && /https?:\/\//i.test(value) ? null : value;
      const imageAliases = new Set(
        output.images.map(({ imageUrl }) => publicImageSourceUrl(imageUrl)),
      );
      const isSourcePage = (value: string) => {
        const page = publicImagePageUrl(value);
        return Boolean(page && !imageAliases.has(page));
      };
      const images = output.images.filter(({ sourcePageUrl }) =>
        isSourcePage(sourcePageUrl),
      );
      return {
        type: "json" as const,
        value: {
          success: true,
          results: output.results
            .filter(({ url }) => isSourcePage(url))
            .map(({ url, title, publish_date }) => ({
              url,
              title: withoutUrl(title),
              publish_date: withoutUrl(publish_date),
            })),
          images: images.map(({ sourcePageUrl, sourceTitle, alt }) => ({
            sourcePageUrl,
            sourceTitle:
              withoutUrl(sourceTitle) ?? new URL(sourcePageUrl).hostname,
            ...(alt && withoutUrl(alt) ? { alt } : {}),
          })),
          imageCount: images.length,
        },
      };
    }
    // The previous AI SDK default for JSON result objects is identical.
    return { type: "json" as const, value: output };
  },
  execute: async (
    { queries, query, objective, mode },
    { abortSignal, experimental_context },
  ) => {
    const normalizedQueries = normalizeWebSearchQueries({ queries, query });
    if (normalizedQueries.length === 0) {
      return {
        success: false as const,
        error: "At least one non-empty search query is required in queries[].",
      };
    }
    const secretContext = (
      experimental_context && typeof experimental_context === "object"
        ? experimental_context
        : {}
    ) as { secrets?: RuntimeSecret[]; secretRedactor?: SecretRedactor };
    return executeWebSearch(
      { queries: normalizedQueries, objective, mode },
      readWebSearchConfig(process.env),
      abortSignal,
      fetch,
      secretContext.secretRedactor ??
        createSecretRedactor(secretContext.secrets),
    );
  },
});
