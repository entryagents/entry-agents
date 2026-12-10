import { tool } from "ai";
import { z } from "zod";

const xLookupInputSchema = z.object({
  username: z
    .string()
    .min(1)
    .max(64)
    .describe(
      "X/Twitter handle (with or without leading '@', e.g. 'ONE_SHOT_SX').",
    ),
  maxPosts: z
    .number()
    .int()
    .min(1)
    .max(20)
    .optional()
    .default(10)
    .describe(
      "Maximum number of recent post snippets to return (1-20, default 10).",
    ),
});

export type XLookupInput = z.infer<typeof xLookupInputSchema>;

export interface XLookupResult {
  success: boolean;
  username: string;
  sourceUrl: string;
  title?: string | null;
  bio?: string | null;
  posts: string[];
  rawTextPreview?: string;
  error?: string;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function stripHtmlTags(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

export function parseTwstalkerHtml(
  html: string,
  username: string,
  sourceUrl: string,
  maxPosts: number,
): XLookupResult {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1] ? stripHtmlTags(titleMatch[1]) : null;

  const metaDescMatch = html.match(
    /<meta[^>]+name=["']description["'][^>]+content=["']([\s\S]*?)["'][^>]*>/i,
  );
  const bio = metaDescMatch?.[1]
    ? decodeHtmlEntities(metaDescMatch[1]).trim()
    : null;

  // Extract paragraph / tweet-text blocks from twstalker markup
  const posts: string[] = [];
  const seen = new Set<string>();
  const blockRegex =
    /<(?:p|div)[^>]*class=["'][^"']*(?:activity-descp|tweet|post|description|text)[^"']*["'][^>]*>([\s\S]*?)<\/(?:p|div)>/gi;

  for (const match of html.matchAll(blockRegex)) {
    if (posts.length >= maxPosts) break;
    const cleaned = stripHtmlTags(match[1] ?? "");
    if (cleaned.length >= 12 && !seen.has(cleaned)) {
      seen.add(cleaned);
      posts.push(cleaned.slice(0, 500));
    }
  }

  const rawTextPreview = stripHtmlTags(html).slice(0, 3000);

  return {
    success: true,
    username,
    sourceUrl,
    title,
    bio,
    posts,
    rawTextPreview,
  };
}

export const xLookupTool = tool({
  description:
    "Look up a public X (Twitter) profile and recent posts via x.twstalker.com. Useful for analyzing an X account, bio, positioning, and recent tweets without needing X API keys.",
  needsApproval: false,
  inputSchema: xLookupInputSchema,
  execute: async (
    { username, maxPosts },
    { abortSignal },
  ): Promise<XLookupResult> => {
    const cleanHandle = username
      .trim()
      .replace(/^@+/, "")
      .replace(/[^a-zA-Z0-9_]/g, "");
    const sourceUrl = `https://x.twstalker.com/${encodeURIComponent(cleanHandle)}`;
    if (!cleanHandle) {
      return {
        success: false,
        username,
        sourceUrl,
        posts: [],
        error: "Invalid X username.",
      };
    }

    try {
      const response = await fetch(sourceUrl, {
        method: "GET",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
        signal: abortSignal,
      });

      if (!response.ok) {
        return {
          success: false,
          username: cleanHandle,
          sourceUrl,
          posts: [],
          error: `x.twstalker.com returned HTTP ${response.status}`,
        };
      }

      const html = await response.text();
      return parseTwstalkerHtml(html, cleanHandle, sourceUrl, maxPosts);
    } catch (error) {
      return {
        success: false,
        username: cleanHandle,
        sourceUrl,
        posts: [],
        error:
          error instanceof Error
            ? error.message
            : "Failed to fetch profile from x.twstalker.com",
      };
    }
  },
});
