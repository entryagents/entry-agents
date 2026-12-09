import { createHighlightsPlugin } from "@pierre/words/highlights";
import type {
  Components,
  ControlsConfig,
  PluginConfig,
} from "@pierre/words/react";
import pierreDark from "@pierre/highlights/themes/pierre-dark";
import pierreLight from "@pierre/highlights/themes/pierre-light";
import { parseWorkspaceFileHref } from "@/lib/assistant-file-links";

export const wordsPlugins: PluginConfig = {
  code: createHighlightsPlugin({
    themes: {
      light: pierreLight,
      dark: pierreDark,
    },
  }),
};

export const wordsControls: ControlsConfig = {
  code: {
    copy: true,
    download: false,
  },
};

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const FILE_EXT_BADGES: Record<string, { label: string; colorClass: string }> = {
  ts: { label: "TS", colorClass: "text-blue-600 dark:text-blue-400" },
  tsx: { label: "TSX", colorClass: "text-blue-600 dark:text-blue-400" },
  mts: { label: "TS", colorClass: "text-blue-600 dark:text-blue-400" },
  js: { label: "JS", colorClass: "text-amber-600 dark:text-amber-400" },
  jsx: { label: "JSX", colorClass: "text-amber-600 dark:text-amber-400" },
  mjs: { label: "JS", colorClass: "text-amber-600 dark:text-amber-400" },
  py: { label: "PY", colorClass: "text-sky-600 dark:text-sky-400" },
  go: { label: "GO", colorClass: "text-cyan-600 dark:text-cyan-400" },
  rs: { label: "RS", colorClass: "text-orange-600 dark:text-orange-400" },
  sql: { label: "SQL", colorClass: "text-violet-600 dark:text-violet-400" },
  css: { label: "CSS", colorClass: "text-indigo-600 dark:text-indigo-400" },
  html: { label: "HTML", colorClass: "text-orange-600 dark:text-orange-400" },
  yml: { label: "YML", colorClass: "text-emerald-600 dark:text-emerald-400" },
  yaml: { label: "YML", colorClass: "text-emerald-600 dark:text-emerald-400" },
  toml: { label: "TOML", colorClass: "text-muted-foreground" },
  env: { label: "ENV", colorClass: "text-amber-600 dark:text-amber-400" },
};

export const SVG_PR_OPEN =
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="inline-block h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7"/><line x1="6" y1="9" x2="6" y2="21"/></svg>';
export const SVG_PR_MERGED =
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="inline-block h-3.5 w-3.5 shrink-0 text-violet-600 dark:text-violet-400"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/></svg>';
export const SVG_PR_CLOSED =
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="inline-block h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400"><circle cx="6" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="M6 9v12"/><path d="m21 3-6 6"/><path d="m15 3 6 6"/></svg>';
export const SVG_ISSUE =
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="inline-block h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="1"/></svg>';
export const SVG_ISSUE_CLOSED =
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="inline-block h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>';
const SVG_COMMIT =
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="inline-block h-3.5 w-3.5 shrink-0 text-muted-foreground"><circle cx="12" cy="12" r="3"/><line x1="3" y1="12" x2="9" y2="12"/><line x1="15" y1="12" x2="21" y2="12"/></svg>';
const SVG_FILE_CODE =
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="inline-block h-3.5 w-3.5 shrink-0 text-muted-foreground"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/></svg>';

function renderFileBadgeHtml(filePath: string): string {
  const cleanPath = filePath.split(/[?#]/)[0] ?? filePath;
  const baseName = cleanPath.split("/").pop()?.toLowerCase() ?? "";
  const ext = baseName.includes(".") ? (baseName.split(".").pop() ?? "") : "";
  const badge = FILE_EXT_BADGES[ext];
  if (badge) {
    return `<span aria-hidden="true" class="shrink-0 font-sans text-[10px] font-semibold leading-none tracking-tight ${badge.colorClass}">${badge.label}</span>`;
  }
  return SVG_FILE_CODE;
}

function renderGitHubLinkHtml(
  rawHref: string,
  innerHtml: string,
): string | null {
  try {
    const url = new URL(rawHref);
    if (url.hostname !== "github.com" && url.hostname !== "www.github.com") {
      return null;
    }
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length < 4) return null;
    const [owner, repo, section, target] = parts;
    const plainText = innerHtml.replace(/<[^>]+>/g, "");

    let iconHtml: string | null = null;
    let ghLinkAttr = "";
    if (section === "pull" && /^\d+$/.test(target ?? "")) {
      iconHtml = /\bmerged\b/i.test(plainText)
        ? SVG_PR_MERGED
        : /\bclosed\b/i.test(plainText)
          ? SVG_PR_CLOSED
          : SVG_PR_OPEN;
      ghLinkAttr = ` data-gh-link="${escapeHtmlAttribute(`${owner}/${repo}/pull/${target}`)}"`;
    } else if (section === "issues" && /^\d+$/.test(target ?? "")) {
      iconHtml = /\bclosed\b/i.test(plainText) ? SVG_ISSUE_CLOSED : SVG_ISSUE;
      ghLinkAttr = ` data-gh-link="${escapeHtmlAttribute(`${owner}/${repo}/issues/${target}`)}"`;
    } else if (section === "commit" && /^[0-9a-f]{7,40}$/i.test(target ?? "")) {
      iconHtml = SVG_COMMIT;
    } else if (section === "blob" && parts.length >= 5) {
      iconHtml = renderFileBadgeHtml(parts.slice(4).join("/"));
    }

    if (!iconHtml) return null;

    return `<a href="${escapeHtmlAttribute(rawHref)}"${ghLinkAttr} target="_blank" rel="noopener noreferrer" class="inline-flex max-w-full items-center gap-1 align-baseline font-medium text-foreground no-underline transition-colors hover:underline"><span data-gh-icon="true" class="inline-flex shrink-0">${iconHtml}</span><span>${innerHtml}</span></a>`;
  } catch {
    return null;
  }
}

/**
 * Transforms generated `<a>` HTML from `@pierre/words` so `#workspace-file=`
 * links render as clean file chips with language badges and `data-workspace-file`
 * for click delegation, and GitHub PR/Issue/Commit/Blob links render inline icons.
 */
export function transformWordsAnchorHtml(
  html: string,
  interactive: boolean,
): string {
  const hrefMatch = html.match(/\bhref="([^"]*)"/i);
  if (!hrefMatch) {
    return html;
  }

  const rawHref = hrefMatch[1].replace(/&amp;/g, "&");
  const labelMatch = html.match(/^<a\b[^>]*>([\s\S]*?)<\/a>$/i);
  const innerHtml = labelMatch ? labelMatch[1] : escapeHtmlAttribute(rawHref);

  const workspaceFilePath = parseWorkspaceFileHref(rawHref);
  if (!workspaceFilePath) {
    return renderGitHubLinkHtml(rawHref, innerHtml) ?? html;
  }

  const escapedPath = escapeHtmlAttribute(workspaceFilePath);
  const titleAttr = interactive ? `Open ${escapedPath}` : escapedPath;
  const interactiveClasses = interactive
    ? "cursor-pointer transition-colors hover:border-foreground/20 hover:bg-muted"
    : "cursor-default";
  const fileBadge = renderFileBadgeHtml(workspaceFilePath);

  return `<a href="${escapeHtmlAttribute(rawHref)}" data-workspace-file="${escapedPath}" title="${titleAttr}" class="inline-flex max-w-full items-center gap-1 rounded-md border border-border/60 bg-muted/60 px-1.5 py-0.5 font-mono text-[0.9em] leading-none text-foreground no-underline ${interactiveClasses}">${fileBadge}<span dir="rtl" class="min-w-0 truncate"><bdi>${innerHtml}</bdi></span></a>`;
}

export function createWordsComponents(interactiveLinks: boolean): Components {
  return {
    a: (html: string) => transformWordsAnchorHtml(html, interactiveLinks),
  };
}
