import { tool } from "ai";
import { z } from "zod";
import { isAllowedWebUrl } from "./fetch";

export const httpRequestInputSchema = z.object({
  url: z.string().url(),
  method: z
    .enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"])
    .default("GET"),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  jsonPath: z
    .string()
    .max(200)
    .optional()
    .describe(
      "Optional dot-path to extract from JSON response (e.g. 'data.items') to keep context compact.",
    ),
});

export type HttpRequestInput = z.infer<typeof httpRequestInputSchema>;

function extractJsonPath(data: unknown, path: string): unknown {
  const parts = path.split(".").filter(Boolean);
  let cur: unknown = data;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(part);
      cur = Number.isInteger(idx)
        ? cur[idx]
        : cur.map((item) => (item as Record<string, unknown>)?.[part]);
    } else if (typeof cur === "object") {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

export const httpRequestTool = tool({
  description:
    "Sandbox-free HTTP/REST/GraphQL client with SSRF protection and optional jsonPath projection so large API responses never bloat context.",
  inputSchema: httpRequestInputSchema,
  execute: async ({ url, method, headers, body, jsonPath }) => {
    if (!isAllowedWebUrl(url)) {
      return { ok: false, error: "Blocked URL (private or unsupported host)." };
    }
    try {
      const reqHeaders: Record<string, string> = {
        "User-Agent": "EntryAgent/1.0 (+https://entry.dev)",
        ...headers,
      };
      let reqBody: string | undefined;
      if (body !== undefined && method !== "GET" && method !== "HEAD") {
        if (typeof body === "string") {
          reqBody = body;
        } else {
          reqBody = JSON.stringify(body);
          if (
            !Object.keys(reqHeaders).some(
              (k) => k.toLowerCase() === "content-type",
            )
          ) {
            reqHeaders["Content-Type"] = "application/json";
          }
        }
      }

      const res = await fetch(url, {
        method,
        headers: reqHeaders,
        ...(reqBody !== undefined ? { body: reqBody } : {}),
        signal: AbortSignal.timeout(15_000),
      });
      const contentType = res.headers.get("content-type") ?? "";
      const rawText =
        method === "HEAD" ? "" : (await res.text()).slice(0, 300_000);

      if (contentType.includes("json") && rawText) {
        try {
          const parsed = JSON.parse(rawText) as unknown;
          const projected = jsonPath
            ? extractJsonPath(parsed, jsonPath)
            : parsed;
          return {
            ok: res.ok,
            status: res.status,
            contentType,
            data: projected,
          };
        } catch {
          // Fall through to text
        }
      }

      return {
        ok: res.ok,
        status: res.status,
        contentType,
        body: rawText.slice(0, 8000),
        truncated: rawText.length > 8000,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
  toModelOutput: ({ output }) => ({
    type: "text" as const,
    value: JSON.stringify(output).slice(0, 10_000),
  }),
});
