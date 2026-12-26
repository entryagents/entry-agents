import {
  discardWebBody,
  isAllowedWebUrl,
  MAX_WEB_REDIRECTS,
  readBoundedWebBody,
  REDIRECT_STATUS_CODES,
  validatePublicWebUrl,
  type WebDnsResolver,
} from "./web-fetch-safety";

export const WEB_EXTRACT_MAX_BYTES = 400_000;
export const WEB_EXTRACT_CONCURRENCY = 3;
const WEB_EXTRACT_TIMEOUT_MS = 12_000;

type ExtractPageResult =
  | {
      url: string;
      ok: true;
      title: string;
      excerpt: string;
      truncated: boolean;
    }
  | { url: string; ok: false; error: string };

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

/** Injected resolver/transport are used by tests only; production uses Node DNS and fetch. */
export async function extractWebPages(
  urls: readonly string[],
  maxCharsPerPage: number,
  abortSignal?: AbortSignal,
  dependencies: {
    resolve?: WebDnsResolver;
    fetch?: (url: string, init: RequestInit) => Promise<Response>;
  } = {},
): Promise<{ count: number; results: ExtractPageResult[] }> {
  const results: ExtractPageResult[] = [];
  let cursor = 0;
  const request = dependencies.fetch ?? fetch;
  async function extract(url: string): Promise<ExtractPageResult> {
    if (!isAllowedWebUrl(url)) {
      return { url, ok: false, error: "Blocked URL (private host)." };
    }
    const deadline = AbortSignal.timeout(WEB_EXTRACT_TIMEOUT_MS);
    const signal = abortSignal
      ? AbortSignal.any([abortSignal, deadline])
      : deadline;
    let currentUrl = url;
    try {
      for (let hop = 0; hop <= MAX_WEB_REDIRECTS; hop++) {
        const parsed = await validatePublicWebUrl(
          currentUrl,
          signal,
          dependencies.resolve,
        );
        const res = await request(parsed.toString(), {
          headers: {
            "User-Agent": "EntryAgent/1.0 (+https://entry.dev)",
            Accept: "text/html, text/plain, application/json;q=0.9",
          },
          redirect: "manual",
          signal,
        });
        if (REDIRECT_STATUS_CODES.has(res.status)) {
          discardWebBody(res);
          const location = res.headers.get("location");
          if (!location) throw new Error("Redirect missing Location header");
          if (hop >= MAX_WEB_REDIRECTS) throw new Error("Too many redirects");
          currentUrl = new URL(location, parsed).toString();
          continue;
        }
        if (!res.ok) {
          discardWebBody(res);
          return { url, ok: false, error: `HTTP ${res.status}` };
        }
        const { rawText, hitByteCap } = await readBoundedWebBody(
          res,
          WEB_EXTRACT_MAX_BYTES,
          signal,
        );
        const contentType = (
          res.headers.get("content-type") ?? ""
        ).toLowerCase();
        // Preserve the requested URL, title and excerpt fields even after a public redirect.
        const { title, text } = contentType.includes("html")
          ? htmlToCleanText(rawText)
          : { title: url, text: rawText };
        return {
          url,
          ok: true,
          title,
          excerpt: text.slice(0, maxCharsPerPage),
          truncated: hitByteCap || text.length > maxCharsPerPage,
        };
      }
      throw new Error("Too many redirects");
    } catch (err) {
      return {
        url,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  const workers = Array.from(
    { length: Math.min(WEB_EXTRACT_CONCURRENCY, urls.length) },
    async () => {
      while (cursor < urls.length) {
        const index = cursor++;
        const url = urls[index];
        if (url === undefined) continue;
        results[index] = await extract(url);
      }
    },
  );
  await Promise.all(workers);
  return { count: results.length, results };
}
