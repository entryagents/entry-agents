import { tool } from "ai";
import { z } from "zod";
import { isAllowedWebUrl } from "./fetch";

export const webExtractInputSchema = z.object({
  urls: z.array(z.string().url()).min(1).max(5),
  maxCharsPerPage: z.number().int().min(400).max(4000).default(2000),
});

export type WebExtractInput = z.infer<typeof webExtractInputSchema>;

function htmlToCleanText(html: string): { title: string; text: string } {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "")
    .replaceAll(/\s+/g, " ")
    .trim();
  const stripped = html
    .replaceAll(
      /<(script|style|noscript|svg|nav|footer)[^>]*>[\s\S]*?<\/\1>/gi,
      " ",
    )
    .replaceAll(/<[^>]+>/g, " ")
    .replaceAll(/&nbsp;/gi, " ")
    .replaceAll(/&amp;/gi, "&")
    .replaceAll(/&lt;/gi, "<")
    .replaceAll(/&gt;/gi, ">")
    .replaceAll(/\s+/g, " ")
    .trim();
  return { title: title.slice(0, 180), text: stripped };
}

export const webExtractTool = tool({
  description:
    "Parallel sandbox-free batch web extractor. Fetches up to 5 URLs concurrently, strips boilerplate/scripts, and returns compact clean excerpts strictly bounded to protect context.",
  inputSchema: webExtractInputSchema,
  execute: async ({ urls, maxCharsPerPage }) => {
    const results = await Promise.all(
      urls.map(async (url) => {
        if (!isAllowedWebUrl(url)) {
          return { url, ok: false, error: "Blocked URL (private host)." };
        }
        try {
          const res = await fetch(url, {
            headers: {
              "User-Agent": "EntryAgent/1.0 (+https://entry.dev)",
              Accept: "text/html, text/plain, application/json;q=0.9",
            },
            signal: AbortSignal.timeout(12_000),
          });
          if (!res.ok) {
            return { url, ok: false, error: `HTTP ${res.status}` };
          }
          const raw = (await res.text()).slice(0, 400_000);
          const contentType = res.headers.get("content-type") ?? "";
          if (contentType.includes("html")) {
            const { title, text } = htmlToCleanText(raw);
            return {
              url,
              ok: true,
              title,
              excerpt: text.slice(0, maxCharsPerPage),
              truncated: text.length > maxCharsPerPage,
            };
          }
          return {
            url,
            ok: true,
            title: url,
            excerpt: raw.slice(0, maxCharsPerPage),
            truncated: raw.length > maxCharsPerPage,
          };
        } catch (err) {
          return {
            url,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );
    return { count: results.length, results };
  },
  toModelOutput: ({ output }) => ({
    type: "text" as const,
    value: JSON.stringify(output).slice(0, 12_000),
  }),
});
