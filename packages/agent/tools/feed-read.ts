import { tool } from "ai";
import { z } from "zod";
import { isAllowedWebUrl } from "./fetch";

export const feedReadInputSchema = z.object({
  url: z.string().url(),
  limit: z.number().int().min(1).max(30).default(12),
  sinceIso: z.string().optional(),
});

export type FeedReadInput = z.infer<typeof feedReadInputSchema>;

function stripTags(raw: string): string {
  return raw
    .replaceAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replaceAll(/<[^>]+>/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
}

function matchTag(xml: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i");
  const m = xml.match(re);
  return m?.[1] ? stripTags(m[1]) : "";
}

export const feedReadTool = tool({
  description:
    "Sandbox-free RSS, Atom, and JSON Feed reader for monitoring blogs, releases, changelogs, HN/news feeds, and status pages. Strictly bounded output.",
  inputSchema: feedReadInputSchema,
  execute: async ({ url, limit, sinceIso }) => {
    if (!isAllowedWebUrl(url)) {
      return {
        success: false,
        error: "Blocked URL (private or unsupported host).",
      };
    }
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": "EntryAgent/1.0 (+https://entry.dev)",
          Accept:
            "application/rss+xml, application/atom+xml, application/feed+json, application/xml, text/xml;q=0.9",
        },
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) {
        return { success: false, error: `HTTP ${res.status} fetching feed` };
      }
      const raw = (await res.text()).slice(0, 600_000);
      const sinceMs = sinceIso ? Date.parse(sinceIso) : Number.NaN;
      const items: Array<{
        title: string;
        link: string;
        publishedAt: string;
        summary: string;
      }> = [];

      if (raw.trimStart().startsWith("{")) {
        const json = JSON.parse(raw) as {
          items?: Array<{
            title?: string;
            url?: string;
            date_published?: string;
            summary?: string;
            content_text?: string;
          }>;
        };
        for (const it of json.items ?? []) {
          const pub = it.date_published ?? "";
          if (!Number.isNaN(sinceMs) && pub && Date.parse(pub) < sinceMs)
            continue;
          items.push({
            title: (it.title ?? "").slice(0, 180),
            link: (it.url ?? "").slice(0, 300),
            publishedAt: pub,
            summary: (it.summary ?? it.content_text ?? "").slice(0, 260),
          });
        }
      } else {
        const blocks =
          raw.match(/<(item|entry)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi) ?? [];
        for (const block of blocks) {
          const title = matchTag(block, "title");
          const atomHref = block.match(/<link[^>]+href=["']([^"']+)["']/i)?.[1];
          const link = atomHref || matchTag(block, "link");
          const pub =
            matchTag(block, "pubDate") ||
            matchTag(block, "published") ||
            matchTag(block, "updated");
          if (!Number.isNaN(sinceMs) && pub && Date.parse(pub) < sinceMs)
            continue;
          const summary =
            matchTag(block, "description") ||
            matchTag(block, "summary") ||
            matchTag(block, "content");
          items.push({
            title: title.slice(0, 180),
            link: link.slice(0, 300),
            publishedAt: pub,
            summary: summary.slice(0, 260),
          });
        }
      }

      return {
        success: true,
        url,
        count: Math.min(limit, items.length),
        totalFound: items.length,
        items: items.slice(0, limit),
      };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
  toModelOutput: ({ output }) => ({
    type: "text" as const,
    value: JSON.stringify(output).slice(0, 10_000),
  }),
});
