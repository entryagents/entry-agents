"use client";

import {
  CircleDot,
  FileCode2,
  FileJson,
  FileText,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Terminal,
} from "lucide-react";
import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { parseWorkspaceFileHref } from "@/lib/assistant-file-links";
import { cn } from "@/lib/utils";

type StreamdownAnchorProps = ComponentPropsWithoutRef<"a"> & {
  node?: unknown;
};

export type AssistantFileLinkProps = StreamdownAnchorProps & {
  onOpenFile?: (filePath: string) => void;
};

const fileChipClassName =
  "inline-flex max-w-full items-center gap-1 rounded-md border border-border/60 bg-muted/60 px-1.5 py-0.5 font-mono text-[0.9em] leading-none text-foreground no-underline";

const githubInlineLinkClassName =
  "inline-flex max-w-full items-center gap-1 rounded-md px-1 py-0.5 font-medium text-foreground no-underline transition-colors hover:bg-muted/80 hover:underline";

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

function renderFileTypeIcon(filePath: string) {
  const cleanPath = filePath.split(/[?#]/)[0] ?? filePath;
  const baseName = cleanPath.split("/").pop()?.toLowerCase() ?? "";
  const ext = baseName.includes(".") ? (baseName.split(".").pop() ?? "") : "";

  if (ext === "json" || ext === "jsonc") {
    return (
      <FileJson className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
    );
  }
  if (ext === "sh" || ext === "bash" || ext === "zsh") {
    return (
      <Terminal className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
    );
  }
  if (ext === "md" || ext === "mdx" || ext === "txt") {
    return <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />;
  }

  const badge = FILE_EXT_BADGES[ext];
  if (badge) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "shrink-0 font-sans text-[10px] font-semibold leading-none tracking-tight",
          badge.colorClass,
        )}
      >
        {badge.label}
      </span>
    );
  }

  return <FileCode2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />;
}

function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractText).join("");
  }
  return "";
}

type GitHubLinkKind =
  | { kind: "pr"; merged: boolean }
  | { kind: "issue" }
  | { kind: "commit" }
  | { kind: "file"; filePath: string };

function parseGitHubLinkKind(
  href: string | undefined,
  labelText: string,
): GitHubLinkKind | null {
  if (!href) return null;
  try {
    const url = new URL(href);
    if (url.hostname !== "github.com" && url.hostname !== "www.github.com") {
      return null;
    }
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length < 4) return null;
    const section = parts[2];
    if (section === "pull" && /^\d+$/.test(parts[3] ?? "")) {
      const merged = /\bmerged\b/i.test(labelText);
      return { kind: "pr", merged };
    }
    if (section === "issues" && /^\d+$/.test(parts[3] ?? "")) {
      return { kind: "issue" };
    }
    if (section === "commit" && /^[0-9a-f]{7,40}$/i.test(parts[3] ?? "")) {
      return { kind: "commit" };
    }
    if (section === "blob" && parts.length >= 5) {
      return { kind: "file", filePath: parts.slice(4).join("/") };
    }
    return null;
  } catch {
    return null;
  }
}

export function AssistantFileLink({
  children,
  className,
  href,
  onOpenFile,
  node: _node,
  ...anchorProps
}: AssistantFileLinkProps) {
  const workspaceFilePath = parseWorkspaceFileHref(href);
  if (!workspaceFilePath) {
    const labelText = extractText(children);
    const ghLink = parseGitHubLinkKind(href, labelText);

    if (ghLink) {
      let icon: ReactNode;
      if (ghLink.kind === "pr") {
        icon = ghLink.merged ? (
          <GitMerge className="h-3.5 w-3.5 shrink-0 text-violet-600 dark:text-violet-400" />
        ) : (
          <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
        );
      } else if (ghLink.kind === "issue") {
        icon = (
          <CircleDot className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
        );
      } else if (ghLink.kind === "commit") {
        icon = (
          <GitCommitHorizontal className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        );
      } else {
        icon = renderFileTypeIcon(ghLink.filePath);
      }

      return (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className={cn(githubInlineLinkClassName, className)}
          {...anchorProps}
        >
          {icon}
          <span className="truncate">{children}</span>
        </a>
      );
    }

    return (
      <a href={href} className={className} {...anchorProps}>
        {children}
      </a>
    );
  }

  const content = children ?? workspaceFilePath;
  const fileIcon = renderFileTypeIcon(workspaceFilePath);

  // Truncate from the left so the filename is always visible:
  // "…components/assistant-file-link.tsx" instead of "apps/web/compone…"
  const chipContent = (
    <span dir="rtl" className="min-w-0 truncate">
      <bdi>{content}</bdi>
    </span>
  );

  if (!onOpenFile) {
    return (
      <span
        className={cn(fileChipClassName, "cursor-default", className)}
        title={workspaceFilePath}
      >
        {fileIcon}
        {chipContent}
      </span>
    );
  }

  return (
    <button
      type="button"
      className={cn(
        fileChipClassName,
        "cursor-pointer transition-colors hover:border-foreground/20 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
        className,
      )}
      onClick={() => onOpenFile(workspaceFilePath)}
      title={`Open ${workspaceFilePath}`}
    >
      {fileIcon}
      {chipContent}
    </button>
  );
}
