import { createHash, randomUUID } from "node:crypto";
import { tool } from "ai";
import { z } from "zod";

function parseCsvRows(text: string, delimiter = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => cell.trim().length > 0));
}

function escapeCsvCell(value: unknown): string {
  const str = value == null ? "" : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

function toMarkdownTable(
  headers: string[],
  rows: Array<Record<string, unknown>>,
): string {
  const escapeMd = (v: unknown) =>
    (v == null ? "" : String(v)).replaceAll("|", "\\|").replaceAll("\n", " ");
  const headerLine = `| ${headers.map(escapeMd).join(" | ")} |`;
  const sepLine = `| ${headers.map(() => "---").join(" | ")} |`;
  const bodyLines = rows.map(
    (r) => `| ${headers.map((h) => escapeMd(r[h])).join(" | ")} |`,
  );
  return [headerLine, sepLine, ...bodyLines].join("\n");
}

function resolveJsonPath(root: unknown, path: string): unknown {
  if (!path || path === "$" || path === ".") return root;
  const segments = path
    .replace(/^\$\.?/, "")
    .split(/\.|\[(\d+)\]/)
    .filter((s) => s !== undefined && s !== "");

  let current: unknown = root;
  for (const seg of segments) {
    if (current == null || typeof current !== "object") {
      return undefined;
    }
    if (Array.isArray(current)) {
      const idx = Number(seg);
      current = Number.isInteger(idx) ? current[idx] : undefined;
    } else {
      current = (current as Record<string, unknown>)[seg];
    }
  }
  return current;
}

const dataTransformInputSchema = z.object({
  action: z
    .enum(["parse_csv", "query_json", "convert", "encode_decode"])
    .describe(
      "parse_csv: parse CSV/TSV with column stats & filtering; query_json: query JSON by dot/index path; convert: convert between csv, json, and markdown_table; encode_decode: base64/url/sha256/uuid utilities.",
    ),
  data: z
    .string()
    .optional()
    .describe("Input CSV, TSV, JSON, or plain text string"),
  delimiter: z
    .string()
    .optional()
    .describe("CSV delimiter (defaults to ','; use '\\t' for TSV)"),
  filterColumn: z.string().optional(),
  filterValue: z.string().optional(),
  limit: z.number().int().min(1).max(500).optional(),
  path: z
    .string()
    .optional()
    .describe("Dot/bracket path for query_json (e.g. 'data.items[0].price')"),
  fromFormat: z.enum(["csv", "json"]).optional(),
  toFormat: z.enum(["csv", "json", "markdown_table"]).optional(),
  operation: z
    .enum([
      "base64_encode",
      "base64_decode",
      "url_encode",
      "url_decode",
      "sha256",
      "uuid",
    ])
    .optional()
    .describe("Operation for encode_decode"),
});

export type DataTransformInput = z.infer<typeof dataTransformInputSchema>;

export const dataTransformTool = tool({
  description:
    "Sandbox-free data processing tool: parse & summarize CSV/TSV tables, query JSON paths, convert between CSV/JSON/Markdown tables, and run base64/URL/SHA-256/UUID utilities instantly without booting a sandbox.",
  inputSchema: dataTransformInputSchema,
  execute: async (input) => {
    try {
      if (input.action === "parse_csv") {
        if (!input.data) {
          return { success: false, error: "data is required for parse_csv" };
        }
        const rawRows = parseCsvRows(input.data, input.delimiter ?? ",");
        if (rawRows.length === 0) {
          return { success: true, rowCount: 0, columns: [], rows: [] };
        }
        const headers = rawRows[0]!.map((h) => h.trim());
        let records = rawRows.slice(1).map((r) => {
          const obj: Record<string, string> = {};
          headers.forEach((h, idx) => {
            obj[h] = r[idx] ?? "";
          });
          return obj;
        });

        if (input.filterColumn && input.filterValue !== undefined) {
          const needle = input.filterValue.toLowerCase();
          records = records.filter((r) =>
            (r[input.filterColumn!] ?? "").toLowerCase().includes(needle),
          );
        }

        const numericStats: Record<
          string,
          { count: number; min: number; max: number; sum: number; avg: number }
        > = {};
        for (const col of headers) {
          const nums: number[] = [];
          for (const r of records) {
            const raw = (r[col] ?? "").replaceAll(",", "").trim();
            if (raw !== "" && !Number.isNaN(Number(raw))) {
              nums.push(Number(raw));
            }
          }
          if (nums.length > 0 && nums.length >= records.length * 0.5) {
            const sum = nums.reduce((a, b) => a + b, 0);
            numericStats[col] = {
              count: nums.length,
              min: Math.min(...nums),
              max: Math.max(...nums),
              sum: Number(sum.toFixed(6)),
              avg: Number((sum / nums.length).toFixed(6)),
            };
          }
        }

        const limit = input.limit ?? 50;
        return {
          success: true,
          rowCount: records.length,
          columns: headers,
          numericStats,
          rows: records.slice(0, limit),
          truncated: records.length > limit,
        };
      }

      if (input.action === "query_json") {
        if (!input.data) {
          return { success: false, error: "data is required for query_json" };
        }
        const parsed: unknown = JSON.parse(input.data);
        const value = resolveJsonPath(parsed, input.path ?? "$");
        const limit = input.limit ?? 50;
        if (Array.isArray(value)) {
          return {
            success: true,
            type: "array",
            length: value.length,
            result: value.slice(0, limit),
            truncated: value.length > limit,
          };
        }
        return {
          success: true,
          type: value === null ? "null" : typeof value,
          result: value,
        };
      }

      if (input.action === "convert") {
        if (!input.data || !input.fromFormat || !input.toFormat) {
          return {
            success: false,
            error: "data, fromFormat, and toFormat are required for convert",
          };
        }
        let rows: Array<Record<string, unknown>> = [];
        let headers: string[] = [];

        if (input.fromFormat === "csv") {
          const rawRows = parseCsvRows(input.data, input.delimiter ?? ",");
          headers = (rawRows[0] ?? []).map((h) => h.trim());
          rows = rawRows.slice(1).map((r) => {
            const obj: Record<string, unknown> = {};
            headers.forEach((h, idx) => {
              obj[h] = r[idx] ?? "";
            });
            return obj;
          });
        } else {
          const parsed: unknown = JSON.parse(input.data);
          if (!Array.isArray(parsed)) {
            return {
              success: false,
              error: "JSON input for convert must be an array of objects",
            };
          }
          rows = parsed.filter(
            (item): item is Record<string, unknown> =>
              item !== null && typeof item === "object",
          );
          const keySet = new Set<string>();
          for (const r of rows) {
            for (const k of Object.keys(r)) keySet.add(k);
          }
          headers = [...keySet];
        }

        const limited = input.limit ? rows.slice(0, input.limit) : rows;
        if (input.toFormat === "json") {
          return {
            success: true,
            rowCount: limited.length,
            output: JSON.stringify(limited, null, 2),
          };
        }
        if (input.toFormat === "markdown_table") {
          return {
            success: true,
            rowCount: limited.length,
            output: toMarkdownTable(headers, limited),
          };
        }
        // csv
        const lines = [
          headers.map(escapeCsvCell).join(","),
          ...limited.map((r) =>
            headers.map((h) => escapeCsvCell(r[h])).join(","),
          ),
        ];
        return {
          success: true,
          rowCount: limited.length,
          output: lines.join("\n"),
        };
      }

      // encode_decode
      if (!input.operation) {
        return {
          success: false,
          error: "operation is required for encode_decode",
        };
      }
      if (input.operation === "uuid") {
        return { success: true, result: randomUUID() };
      }
      const text = input.data ?? "";
      switch (input.operation) {
        case "base64_encode":
          return {
            success: true,
            result: Buffer.from(text, "utf8").toString("base64"),
          };
        case "base64_decode":
          return {
            success: true,
            result: Buffer.from(text, "base64").toString("utf8"),
          };
        case "url_encode":
          return { success: true, result: encodeURIComponent(text) };
        case "url_decode":
          return { success: true, result: decodeURIComponent(text) };
        case "sha256":
          return {
            success: true,
            result: createHash("sha256").update(text, "utf8").digest("hex"),
          };
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  },
});
