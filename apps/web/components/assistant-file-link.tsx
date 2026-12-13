"use client";

import {
  CircleDot,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
} from "lucide-react";
import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { FileTypeIcon } from "@/components/file-type-icons";
import { parseWorkspaceFileHref } from "@/lib/assistant-file-links";
import { cn } from "@/lib/utils";

type StreamdownAnchorProps = ComponentPropsWithoutRef<"a"> & {
  node?: unknown;
};

export type AssistantFileLinkProps = StreamdownAnchorProps & {
  onOpenFile?: (filePath: string) => void;
};

const githubInlineLinkClassName =
  "inline-flex max-w-full items-center gap-1 rounded-md px-1 py-0.5 font-medium text-foreground no-underline transition-colors hover:bg-muted/80 hover:underline";

function renderFileTypeIcon(filePath: string) {
  return <FileTypeIcon path={filePath} className="h-3.5 w-3.5 shrink-0" />;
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

  const chipContent = (
    <span className="min-w-0 truncate rounded-md bg-[#EDF2FA] px-1.5 py-0.5 font-mono text-[0.86em] leading-none text-[#2C4A78] dark:bg-[#202735] dark:text-[#9DB8E0]">
      <bdi>{content}</bdi>
    </span>
  );

  if (!onOpenFile) {
    return (
      <span
        className={cn(
          "inline-flex max-w-full items-center gap-1 align-baseline text-foreground no-underline cursor-default",
          className,
        )}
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
        "inline-flex max-w-full items-center gap-1 align-baseline text-foreground no-underline cursor-pointer transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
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
