import { tool } from "ai";
import { z } from "zod";
import {
  buildDocxBuffer,
  buildIcsContent,
  buildPdfBuffer,
  buildPptxBuffer,
  buildXlsxBuffer,
} from "./ooxml-pdf-builder";

const MAX_ARTIFACT_BYTES = 1_500_000;

export const createArtifactInputSchema = z.object({
  kind: z.enum(["xlsx", "docx", "pptx", "pdf", "ics"]),
  title: z.string().min(1).max(160),
  filename: z.string().min(1).max(120).optional(),
  sheets: z
    .array(
      z.object({
        name: z.string().min(1).max(40),
        rows: z.array(
          z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])),
        ),
      }),
    )
    .optional(),
  sections: z
    .array(
      z.object({
        heading: z.string().optional(),
        paragraphs: z.array(z.string()).optional(),
        bullets: z.array(z.string()).optional(),
      }),
    )
    .optional(),
  slides: z
    .array(
      z.object({
        title: z.string(),
        bullets: z.array(z.string()),
        notes: z.string().optional(),
      }),
    )
    .optional(),
  events: z
    .array(
      z.object({
        summary: z.string(),
        startIso: z.string(),
        endIso: z.string(),
        description: z.string().optional(),
        location: z.string().optional(),
      }),
    )
    .optional(),
});

export type CreateArtifactInput = z.infer<typeof createArtifactInputSchema>;

function slugify(title: string): string {
  return (
    title
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-+|-+$/g, "")
      .slice(0, 60) || "artifact"
  );
}

const MIME_BY_KIND: Record<CreateArtifactInput["kind"], string> = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  pdf: "application/pdf",
  ics: "text/calendar; charset=utf-8",
};

export const createArtifactTool = tool({
  description:
    "Sandbox-free downloadable file generator. Creates real Excel (.xlsx), Word (.docx), PowerPoint (.pptx), PDF (.pdf), or Calendar (.ics) files instantaneously without a sandbox. Binary payloads are rendered as download cards in the UI and stripped from model context.",
  inputSchema: createArtifactInputSchema,
  execute: async (input) => {
    try {
      let buf: Buffer;
      let summaryDetail = "";
      if (input.kind === "xlsx") {
        const sheets = input.sheets ?? [];
        buf = buildXlsxBuffer(sheets);
        const totalRows = sheets.reduce((acc, s) => acc + s.rows.length, 0);
        summaryDetail = `${sheets.length} sheet(s), ${totalRows} row(s)`;
      } else if (input.kind === "docx") {
        const sections = input.sections ?? [];
        buf = buildDocxBuffer({ title: input.title, sections });
        summaryDetail = `${sections.length} section(s)`;
      } else if (input.kind === "pptx") {
        const slides = input.slides ?? [];
        buf = buildPptxBuffer({ title: input.title, slides });
        summaryDetail = `${slides.length} slide(s)`;
      } else if (input.kind === "pdf") {
        const sections = input.sections ?? [];
        buf = buildPdfBuffer({ title: input.title, sections });
        summaryDetail = `${sections.length} section(s)`;
      } else {
        const events = input.events ?? [];
        buf = Buffer.from(
          buildIcsContent({ calendarName: input.title, events }),
          "utf8",
        );
        summaryDetail = `${events.length} event(s)`;
      }

      if (buf.length > MAX_ARTIFACT_BYTES) {
        return {
          success: false,
          error: `Generated artifact exceeds ${MAX_ARTIFACT_BYTES} byte limit (${buf.length} bytes).`,
        };
      }

      const filename =
        input.filename?.trim() || `${slugify(input.title)}.${input.kind}`;
      return {
        success: true,
        kind: input.kind,
        title: input.title,
        filename,
        mimeType: MIME_BY_KIND[input.kind],
        bytes: buf.length,
        summaryDetail,
        base64: buf.toString("base64"),
      };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
  toModelOutput: ({ output }) => {
    const o = output as {
      success?: boolean;
      filename?: string;
      kind?: string;
      bytes?: number;
      summaryDetail?: string;
      error?: string;
    };
    if (!o.success) {
      return {
        type: "text" as const,
        value: `create_artifact failed: ${o.error ?? "unknown error"}`,
      };
    }
    return {
      type: "text" as const,
      value: `Created downloadable ${o.kind?.toUpperCase()} artifact "${o.filename}" (${o.bytes} bytes, ${o.summaryDetail}). Rendered in UI for download.`,
    };
  },
});
