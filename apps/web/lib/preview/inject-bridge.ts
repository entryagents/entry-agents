import { PREVIEW_BRIDGE_SOURCE } from "./bridge-script";

/** Inserts `<base>` and the bridge script right after `<head>` (or at the top). */
export function injectBridge(html: string, baseHref: string): string {
  const safeBase = baseHref.replace(/"/g, "&quot;");
  const tags = `<base href="${safeBase}"><script>${PREVIEW_BRIDGE_SOURCE.replace(/<\/script/gi, "<\\/script")}</script>`;
  const headMatch = /<head[^>]*>/i.exec(html);
  if (headMatch) {
    const end = headMatch.index + headMatch[0].length;
    return html.slice(0, end) + tags + html.slice(end);
  }
  return tags + html;
}

export type EmbedProbe = {
  ok: boolean;
  status: number;
  embeddable: boolean;
  reason: string | null;
};

/** Decides whether a response can be shown in an iframe from its headers. */
export function classifyEmbedding(
  status: number,
  headers: { get(name: string): string | null },
): EmbedProbe {
  const xfo = headers.get("x-frame-options")?.toLowerCase() ?? "";
  const csp = headers.get("content-security-policy")?.toLowerCase() ?? "";
  const ancestors = /frame-ancestors\s+([^;]*)/.exec(csp)?.[1]?.trim();
  if (status >= 500) {
    return {
      ok: false,
      status,
      embeddable: false,
      reason: `Server error ${status}`,
    };
  }
  if (status === 404) {
    return {
      ok: false,
      status,
      embeddable: false,
      reason: "Page not found (404)",
    };
  }
  if (xfo.includes("deny") || xfo.includes("sameorigin")) {
    return {
      ok: true,
      status,
      embeddable: false,
      reason: "This site blocks embedding",
    };
  }
  if (ancestors && !ancestors.includes("*") && ancestors !== "") {
    return {
      ok: true,
      status,
      embeddable: false,
      reason: "This site blocks embedding",
    };
  }
  return { ok: status < 400, status, embeddable: true, reason: null };
}
