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
- Returns up to ${MAX_RESULTS} ranked results with short excerpts -- read a result's full page with web_fetch or agent-browser if the excerpt isn't enough.`,
  inputSchema: searchInputSchema,
  outputSchema: searchOutputSchema,
  execute: async (
    { queries, query, objective },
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
      { queries: normalizedQueries, objective },
      readWebSearchConfig(process.env),
      abortSignal,
      fetch,
      secretContext.secretRedactor ??
        createSecretRedactor(secretContext.secrets),
    );
  },
});
