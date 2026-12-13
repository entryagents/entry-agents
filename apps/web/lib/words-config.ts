import { createHighlightsPlugin } from "@pierre/words/highlights";
import type {
  Components,
  ControlsConfig,
  PluginConfig,
} from "@pierre/words/react";
import pierreDark from "@pierre/highlights/themes/pierre-dark";
import pierreLight from "@pierre/highlights/themes/pierre-light";
import {
  DefaultFileIcon,
  FileIcon as SymbolsFileIcon,
} from "@react-symbols/icons/utils";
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

const SVG_ATTR_MAP: Record<string, string> = {
  className: "class",
  clipPath: "clip-path",
  clipRule: "clip-rule",
  fillOpacity: "fill-opacity",
  fillRule: "fill-rule",
  gradientTransform: "gradientTransform",
  gradientUnits: "gradientUnits",
  maskUnits: "maskUnits",
  preserveAspectRatio: "preserveAspectRatio",
  stopColor: "stop-color",
  stopOpacity: "stop-opacity",
  strokeDasharray: "stroke-dasharray",
  strokeDashoffset: "stroke-dashoffset",
  strokeLinecap: "stroke-linecap",
  strokeLinejoin: "stroke-linejoin",
  strokeMiterlimit: "stroke-miterlimit",
  strokeOpacity: "stroke-opacity",
  strokeWidth: "stroke-width",
  viewBox: "viewBox",
  xlinkHref: "xlink:href",
};

interface ReactElementLike {
  type: unknown;
  props?: Record<string, unknown>;
}

function isReactElementLike(value: unknown): value is ReactElementLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    (typeof (value as ReactElementLike).type === "string" ||
      typeof (value as ReactElementLike).type === "function")
  );
}

/**
 * Pure, client-safe serializer for `@react-symbols/icons` SVG elements so
 * inline chat file links rendered via `@pierre/words` use the exact same
 * VS Code Symbols file/language logos as File Summary and Workspace.
 */
function serializeSvgReactNode(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") {
    return "";
  }
  if (typeof node === "string" || typeof node === "number") {
    return escapeHtmlAttribute(String(node));
  }
  if (Array.isArray(node)) {
    return node.map((child) => serializeSvgReactNode(child)).join("");
  }
  if (!isReactElementLike(node)) {
    return "";
  }

  if (typeof node.type === "function") {
    const fn = node.type as (props: Record<string, unknown>) => unknown;
    return serializeSvgReactNode(fn(node.props ?? {}));
  }

  const tag = node.type as string;
  const props = node.props ?? {};
  const attrs: string[] = [];

  for (const [key, rawVal] of Object.entries(props)) {
    if (
      key === "children" ||
      key === "key" ||
      key === "ref" ||
      rawVal === undefined ||
      rawVal === null ||
      rawVal === false
    ) {
      continue;
    }
    const attrName = SVG_ATTR_MAP[key] ?? key;
    if (rawVal === true) {
      attrs.push(attrName);
    } else if (typeof rawVal === "string" || typeof rawVal === "number") {
      attrs.push(`${attrName}="${escapeHtmlAttribute(String(rawVal))}"`);
    }
  }

  const childrenHtml = serializeSvgReactNode(props.children);
  const attrStr = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
  if (!childrenHtml) {
    return `<${tag}${attrStr} />`;
  }
  return `<${tag}${attrStr}>${childrenHtml}</${tag}>`;
}

export const SVG_PR_OPEN =
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="inline-block h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7"/><line x1="6" y1="9" x2="6" y2="21"/></svg>';
export const SVG_PR_MERGED =
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="inline-block h-3.5 w-3.5 shrink-0 text-violet-600 dark:text-violet-400"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/></svg>';
export const SVG_PR_CLOSED =
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="inline-block h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400"><circle cx="6" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="M6 9v12"/><path d="m21 3-6 6"/><path d="m15 3 6 6"/></svg>';
export const SVG_PR_DRAFT =
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="inline-block h-3.5 w-3.5 shrink-0 text-muted-foreground"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M18 6V5"/><path d="M18 11v-1"/><line x1="6" y1="9" x2="6" y2="21"/></svg>';
export const SVG_ISSUE =
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="inline-block h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="1"/></svg>';
export const SVG_ISSUE_CLOSED =
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="inline-block h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>';
const SVG_COMMIT =
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="inline-block h-3.5 w-3.5 shrink-0 text-muted-foreground"><circle cx="12" cy="12" r="3"/><line x1="3" y1="12" x2="9" y2="12"/><line x1="15" y1="12" x2="21" y2="12"/></svg>';
const SVG_FILE_FALLBACK =
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="inline-block h-3.5 w-3.5 shrink-0 text-muted-foreground"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/></svg>';

const fileIconHtmlCache = new Map<string, string>();

function renderFileIconHtml(filePath: string): string {
  const cleanPath = filePath.split(/[?#]/)[0] ?? filePath;
  const baseName = cleanPath.split("/").pop()?.trim() ?? "";
  const cacheKey = baseName.toLowerCase();

  const cached = fileIconHtmlCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  let html = "";
  try {
    const iconElement = baseName
      ? SymbolsFileIcon({
          fileName: baseName,
          autoAssign: true,
          width: 14,
          height: 14,
          className: "inline-block h-3.5 w-3.5 shrink-0",
          "aria-hidden": true,
        })
      : DefaultFileIcon({
          width: 14,
          height: 14,
          className: "inline-block h-3.5 w-3.5 shrink-0",
          "aria-hidden": true,
        });
    html = serializeSvgReactNode(iconElement);
  } catch {
    html = "";
  }

  const finalHtml = html.startsWith("<svg") ? html : SVG_FILE_FALLBACK;
  if (fileIconHtmlCache.size < 500) {
    fileIconHtmlCache.set(cacheKey, finalHtml);
  }
  return finalHtml;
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
      iconHtml = renderFileIconHtml(parts.slice(4).join("/"));
    }

    if (!iconHtml) return null;

    return `<a href="${escapeHtmlAttribute(rawHref)}"${ghLinkAttr} target="_blank" rel="noopener noreferrer" class="inline-flex max-w-full items-center gap-1 align-baseline font-medium text-foreground no-underline transition-colors hover:underline"><span data-gh-icon="true" class="inline-flex shrink-0">${iconHtml}</span><span>${innerHtml}</span></a>`;
  } catch {
    return null;
  }
}

/**
 * Transforms generated `<a>` HTML from `@pierre/words` so `#workspace-file=`
 * links render as clean file chips with real `@react-symbols/icons` file logos
 * and `data-workspace-file` for click delegation, and GitHub PR/Issue/Commit/Blob
 * links render inline icons.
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
    ? "cursor-pointer transition-colors hover:brightness-110"
    : "cursor-default";
  const fileIcon = renderFileIconHtml(workspaceFilePath);

  return `<a href="${escapeHtmlAttribute(rawHref)}" data-workspace-file="${escapedPath}" title="${titleAttr}" class="inline-flex max-w-full items-center gap-1 align-baseline no-underline ${interactiveClasses}">${fileIcon}<span class="min-w-0 truncate rounded-md bg-[#EDF2FA] px-1.5 py-0.5 font-mono text-[0.86em] leading-none text-[#2C4A78] dark:bg-[#202735] dark:text-[#9DB8E0]"><bdi>${innerHtml}</bdi></span></a>`;
}

export function createWordsComponents(interactiveLinks: boolean): Components {
  return {
    a: (html: string) => transformWordsAnchorHtml(html, interactiveLinks),
  };
}
