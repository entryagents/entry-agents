"use client";

import "@pierre/words/styles.css";
import { type Components, Markdown } from "@pierre/words/react";
import { memo, useEffect, useMemo, useRef } from "react";
import { cn } from "@/lib/utils";
import {
  createWordsComponents,
  SVG_ISSUE,
  SVG_ISSUE_CLOSED,
  SVG_PR_CLOSED,
  SVG_PR_MERGED,
  SVG_PR_OPEN,
  wordsControls,
  wordsPlugins,
} from "@/lib/words-config";

type GitHubLinkState = "open" | "merged" | "closed";
const ghLinkStateCache = new Map<string, GitHubLinkState>();

function applyGitHubLinkIcon(
  anchor: HTMLAnchorElement,
  kind: "pull" | "issues",
  state: GitHubLinkState,
) {
  const slot = anchor.querySelector<HTMLElement>("[data-gh-icon]");
  if (!slot) return;
  if (kind === "pull") {
    slot.innerHTML =
      state === "merged"
        ? SVG_PR_MERGED
        : state === "closed"
          ? SVG_PR_CLOSED
          : SVG_PR_OPEN;
  } else {
    slot.innerHTML = state === "closed" ? SVG_ISSUE_CLOSED : SVG_ISSUE;
  }
}

type StreamingMarkdownProps = {
  content: string;
  isStreaming?: boolean;
  onOpenFile?: (filePath: string) => void;
  components?: Components;
  className?: string;
};

/**
 * Streaming Markdown renderer powered by `@pierre/words` (Wasm streaming
 * parser + `@pierre/highlights` dual-theme syntax highlighting + math).
 */
export const StreamingMarkdown = memo(function StreamingMarkdown({
  content,
  isStreaming = false,
  onOpenFile,
  components,
  className,
}: StreamingMarkdownProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const onOpenFileRef = useRef(onOpenFile);
  onOpenFileRef.current = onOpenFile;
  const hasOnOpenFile = Boolean(onOpenFile);

  const mergedComponents = useMemo<Components>(() => {
    const base = createWordsComponents(hasOnOpenFile);
    return components ? { ...base, ...components } : base;
  }, [components, hasOnOpenFile]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const handleClick = (event: globalThis.MouseEvent) => {
      if (!(event.target instanceof Element)) return;
      const anchor = event.target.closest<HTMLAnchorElement>(
        "a[data-workspace-file]",
      );
      if (!anchor) return;
      const filePath = anchor.dataset.workspaceFile;
      if (!filePath) return;
      event.preventDefault();
      onOpenFileRef.current?.(filePath);
    };

    container.addEventListener("click", handleClick);
    return () => container.removeEventListener("click", handleClick);
  }, []);

  useEffect(() => {
    if (isStreaming) return;
    const container = containerRef.current;
    if (!container) return;

    const anchors = Array.from(
      container.querySelectorAll<HTMLAnchorElement>("a[data-gh-link]"),
    );
    if (anchors.length === 0) return;

    const missing: Array<{
      key: string;
      owner: string;
      repo: string;
      kind: "pull" | "issues";
      number: number;
    }> = [];
    const seen = new Set<string>();

    for (const anchor of anchors) {
      const key = anchor.dataset.ghLink;
      if (!key) continue;
      const parts = key.split("/");
      if (parts.length !== 4) continue;
      const [owner, repo, kind, numStr] = parts;
      if (kind !== "pull" && kind !== "issues") continue;
      const cached = ghLinkStateCache.get(key);
      if (cached) {
        applyGitHubLinkIcon(anchor, kind, cached);
        continue;
      }
      if (!seen.has(key) && missing.length < 25) {
        seen.add(key);
        const num = Number(numStr);
        if (Number.isInteger(num) && num > 0) {
          missing.push({ key, owner, repo, kind, number: num });
        }
      }
    }

    if (missing.length === 0) return;

    let cancelled = false;
    void fetch("/api/github/link-status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        links: missing.map(({ owner, repo, kind, number }) => ({
          owner,
          repo,
          kind,
          number,
        })),
      }),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { states?: Record<string, GitHubLinkState> } | null) => {
        if (cancelled || !data?.states) return;
        for (const [key, state] of Object.entries(data.states)) {
          ghLinkStateCache.set(key, state);
        }
        for (const anchor of anchors) {
          const key = anchor.dataset.ghLink;
          if (!key) continue;
          const state = data.states[key];
          if (!state) continue;
          const kind = key.split("/")[2];
          if (kind === "pull" || kind === "issues") {
            applyGitHubLinkIcon(anchor, kind, state);
          }
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [content, isStreaming]);

  return (
    <div
      ref={containerRef}
      className={cn(
        "streaming-markdown-root relative min-w-0 max-w-full leading-relaxed break-words [overflow-wrap:anywhere]",
        className,
      )}
    >
      <Markdown
        mode={isStreaming ? "streaming" : "static"}
        isAnimating={isStreaming}
        animated={false}
        math
        plugins={wordsPlugins}
        controls={wordsControls}
        components={mergedComponents}
      >
        {content}
      </Markdown>
    </div>
  );
});
