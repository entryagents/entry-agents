import { tool } from "ai";
import { z } from "zod";

export const createDocumentInputSchema = z.object({
  title: z.string().min(1).max(160).describe("Document title."),
  format: z
    .enum(["markdown", "html", "csv", "json"])
    .describe(
      "Output format: 'markdown' for reports/specs, 'html' for print-to-PDF-ready invoices/decks/one-pagers, 'csv' for spreadsheets, 'json' for structured exports.",
    ),
  filename: z
    .string()
    .min(1)
    .max(120)
    .optional()
    .describe("Optional suggested download filename (e.g. 'q4-report.html')."),
  content: z
    .string()
    .min(1)
    .max(200_000)
    .describe("Complete document content in the requested format."),
});

export type CreateDocumentInput = z.infer<typeof createDocumentInputSchema>;

function defaultExtension(format: CreateDocumentInput["format"]): string {
  switch (format) {
    case "markdown":
      return "md";
    case "html":
      return "html";
    case "csv":
      return "csv";
    case "json":
      return "json";
  }
}

function slugifyTitle(title: string): string {
  return (
    title
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-+|-+$/g, "")
      .slice(0, 60) || "document"
  );
}

export const createDocumentTool = tool({
  description:
    "Fast, sandbox-free document creator. Generate polished reports, specs, print-to-PDF HTML pages, CSV spreadsheets, or JSON exports instantaneously without booting a sandbox.",
  inputSchema: createDocumentInputSchema,
  execute: async ({ title, format, filename, content }) => {
    if (format === "json") {
      try {
        JSON.parse(content);
      } catch (err) {
        return {
          success: false,
          error: `Invalid JSON content: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    const resolvedFilename =
      filename?.trim() || `${slugifyTitle(title)}.${defaultExtension(format)}`;
    const lines = content.split(/\r?\n/).length;
    const words = content.trim().split(/\s+/).filter(Boolean).length;

    return {
      success: true,
      title,
      format,
      filename: resolvedFilename,
      bytes: Buffer.byteLength(content, "utf8"),
      lines,
      words,
      content,
    };
  },
  toModelOutput: ({ output }) => {
    const o = output as {
      success?: boolean;
      filename?: string;
      format?: string;
      bytes?: number;
      words?: number;
      error?: string;
    };
    if (!o.success) {
      return {
        type: "text" as const,
        value: `create_document failed: ${o.error ?? "unknown error"}`,
      };
    }
    return {
      type: "text" as const,
      value: `Created ${o.format} document "${o.filename}" (${o.bytes} bytes, ${o.words} words). Rendered in UI for preview/download.`,
    };
  },
});
