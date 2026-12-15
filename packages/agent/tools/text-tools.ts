import { createHash } from "node:crypto";
import { tool } from "ai";
import { z } from "zod";

export const textToolsInputSchema = z.object({
  action: z.enum([
    "diff",
    "regex_extract",
    "stats",
    "template",
    "hash",
    "base64_encode",
    "base64_decode",
  ]),
  text: z.string().max(150_000).optional(),
  textB: z.string().max(150_000).optional(),
  pattern: z.string().max(300).optional(),
  flags: z.string().max(8).optional(),
  variables: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional(),
  algorithm: z.enum(["sha256", "sha1", "md5"]).optional(),
});

export type TextToolsInput = z.infer<typeof textToolsInputSchema>;

export const textToolsTool = tool({
  description:
    "Sandbox-free text utilities: line-by-line diff, regex extraction, word/reading-time/sentence stats, {{variable}} template rendering, cryptographic hashing, and base64 encode/decode.",
  inputSchema: textToolsInputSchema,
  execute: async (input) => {
    const text = input.text ?? "";
    switch (input.action) {
      case "stats": {
        const words = text.trim() ? text.trim().split(/\s+/).length : 0;
        const lines = text ? text.split(/\r?\n/).length : 0;
        const sentences = text.split(/[.!?]+/).filter((s) => s.trim()).length;
        return {
          chars: text.length,
          words,
          lines,
          sentences,
          estimatedReadingMinutes: Math.max(1, Math.ceil(words / 220)),
        };
      }
      case "hash": {
        const algo = input.algorithm ?? "sha256";
        return {
          algorithm: algo,
          digest: createHash(algo).update(text, "utf8").digest("hex"),
        };
      }
      case "base64_encode":
        return {
          encoded: Buffer.from(text, "utf8").toString("base64").slice(0, 8000),
        };
      case "base64_decode":
        return {
          decoded: Buffer.from(text, "base64").toString("utf8").slice(0, 8000),
        };
      case "template": {
        const vars = input.variables ?? {};
        const rendered = text.replaceAll(
          /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g,
          (_, k: string) => (k in vars ? String(vars[k]) : `{{${k}}}`),
        );
        return { rendered: rendered.slice(0, 8000) };
      }
      case "regex_extract": {
        if (!input.pattern) return { error: "pattern is required" };
        try {
          const flags = (input.flags ?? "g").includes("g")
            ? (input.flags ?? "g")
            : `${input.flags ?? ""}g`;
          const re = new RegExp(input.pattern, flags);
          const matches: string[] = [];
          for (const m of text.matchAll(re)) {
            matches.push(m[1] ?? m[0]);
            if (matches.length >= 100) break;
          }
          return { count: matches.length, matches };
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      }
      case "diff": {
        const aLines = text.split(/\r?\n/);
        const bLines = (input.textB ?? "").split(/\r?\n/);
        const aSet = new Set(aLines);
        const bSet = new Set(bLines);
        const removed = aLines.filter((l) => !bSet.has(l)).slice(0, 60);
        const added = bLines.filter((l) => !aSet.has(l)).slice(0, 60);
        return {
          linesA: aLines.length,
          linesB: bLines.length,
          addedCount: added.length,
          removedCount: removed.length,
          added,
          removed,
        };
      }
    }
  },
  toModelOutput: ({ output }) => ({
    type: "text" as const,
    value: JSON.stringify(output).slice(0, 8000),
  }),
});
