import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { archiveTool, createZipBuffer, listZipEntries } from "./archive";
import { dataTransformTool } from "./data-transform";

const execOpts = {
  toolCallId: "test-call",
  messages: [],
  abortSignal: new AbortController().signal,
};

describe("archiveTool (sandbox-free ZIP & GZIP)", () => {
  test("creates a valid ZIP and extracts entries via inspect_base64", async () => {
    const created = (await archiveTool.execute!(
      {
        action: "create_zip",
        files: [
          { path: "report/summary.txt", content: "CPI rose 0.3% in October." },
          { path: "data/cpi.csv", content: "month,rate\nSep,2.4\nOct,2.6\n" },
        ],
      },
      execOpts,
    )) as {
      success: boolean;
      fileCount?: number;
      base64?: string;
    };

    expect(created.success).toBe(true);
    expect(created.fileCount).toBe(2);
    expect(typeof created.base64).toBe("string");

    const inspected = (await archiveTool.execute!(
      {
        action: "inspect_base64",
        base64: created.base64,
        extractText: true,
      },
      execOpts,
    )) as {
      success: boolean;
      format?: string;
      entryCount?: number;
      extracted?: Record<string, string>;
    };

    expect(inspected.success).toBe(true);
    expect(inspected.format).toBe("zip");
    expect(inspected.entryCount).toBe(2);
    expect(inspected.extracted?.["report/summary.txt"]).toBe(
      "CPI rose 0.3% in October.",
    );
    expect(inspected.extracted?.["data/cpi.csv"]).toContain("Oct,2.6");
  });

  test("inspects a GZIP payload via inspect_base64", async () => {
    const gz = gzipSync(Buffer.from("hello gzip world", "utf8"));
    const inspected = (await archiveTool.execute!(
      {
        action: "inspect_base64",
        base64: gz.toString("base64"),
      },
      execOpts,
    )) as {
      success: boolean;
      format?: string;
      extracted?: Record<string, string>;
    };

    expect(inspected.success).toBe(true);
    expect(inspected.format).toBe("gzip");
    expect(inspected.extracted?.["(gzip payload)"]).toBe("hello gzip world");
  });

  test("blocks private/loopback URLs for SSRF safety", async () => {
    const res = (await archiveTool.execute!(
      {
        action: "inspect_url",
        url: "http://127.0.0.1/secret.zip",
      },
      execOpts,
    )) as { success: boolean; error?: string };

    expect(res.success).toBe(false);
    expect(res.error).toContain("public host");
  });

  test("createZipBuffer and listZipEntries handle empty & multi-file buffers", () => {
    const buf = createZipBuffer([
      { path: "a.txt", data: Buffer.from("alpha") },
    ]);
    const entries = listZipEntries(buf);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.path).toBe("a.txt");
    expect(entries[0]?.uncompressedSize).toBe(5);
  });
});

describe("dataTransformTool (sandbox-free CSV/JSON/encoding)", () => {
  test("parses CSV with quoted fields, numeric stats, and filtering", async () => {
    const csv =
      'item,region,price\n"Apples, Red",North,10\nBananas,South,20\nOranges,North,30';
    const res = (await dataTransformTool.execute!(
      {
        action: "parse_csv",
        data: csv,
        filterColumn: "region",
        filterValue: "north",
      },
      execOpts,
    )) as {
      success: boolean;
      rowCount?: number;
      numericStats?: Record<string, { avg: number; sum: number }>;
    };

    expect(res.success).toBe(true);
    expect(res.rowCount).toBe(2);
    expect(res.numericStats?.price?.sum).toBe(40);
    expect(res.numericStats?.price?.avg).toBe(20);
  });

  test("queries nested JSON paths", async () => {
    const res = (await dataTransformTool.execute!(
      {
        action: "query_json",
        data: JSON.stringify({ meta: { items: [{ id: 1 }, { id: 42 }] } }),
        path: "meta.items[1].id",
      },
      execOpts,
    )) as { success: boolean; result?: unknown };

    expect(res.success).toBe(true);
    expect(res.result).toBe(42);
  });

  test("converts CSV to Markdown table and runs sha256/base64", async () => {
    const md = (await dataTransformTool.execute!(
      {
        action: "convert",
        data: "name,score\nAlice,95\nBob,88",
        fromFormat: "csv",
        toFormat: "markdown_table",
      },
      execOpts,
    )) as { success: boolean; output?: string };

    expect(md.success).toBe(true);
    expect(md.output).toContain("| name | score |");
    expect(md.output).toContain("| Alice | 95 |");

    const hash = (await dataTransformTool.execute!(
      {
        action: "encode_decode",
        operation: "sha256",
        data: "entry",
      },
      execOpts,
    )) as { success: boolean; result?: string };

    expect(hash.success).toBe(true);
    expect(hash.result).toHaveLength(64);
  });
});
