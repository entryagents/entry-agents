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
  SVG_PR_DRAFT,
  SVG_PR_MERGED,
  SVG_PR_OPEN,
  wordsControls,
  wordsPlugins,
} from "@/lib/words-config";

type GitHubLinkState = "open" | "draft" | "merged" | "closed";
const OPEN_STATE_TTL_MS = 20_000;
const TERMINAL_STATE_TTL_MS = 5 * 60_000;
const OPEN_LINK_POLL_INTERVAL_MS = 30_000;

const ghLinkStateCache = new Map<
  string,
  { state: GitHubLinkState; fetchedAt: number }
>();

function getFreshCachedState(key: string): GitHubLinkState | null {
  const entry = ghLinkStateCache.get(key);
  if (!entry) return null;
  const ttl =
    entry.state === "merged" || entry.state === "closed"
      ? TERMINAL_STATE_TTL_MS
      : OPEN_STATE_TTL_MS;
  if (Date.now() - entry.fetchedAt > ttl) {
    return null;
  }
  return entry.state;
}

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
          : state === "draft"
            ? SVG_PR_DRAFT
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

    let cancelled = false;

    const syncLinkStates = (forceRefreshOpen = false) => {
      const anchors = Array.from(
        container.querySelectorAll<HTMLAnchorElement>("a[data-gh-link]"),
      );
      if (anchors.length === 0) return false;

      const toFetch: Array<{
        key: string;
        owner: string;
        repo: string;
        kind: "pull" | "issues";
        number: number;
      }> = [];
      const seen = new Set<string>();
      let hasNonTerminal = false;

      for (const anchor of anchors) {
        const key = anchor.dataset.ghLink;
        if (!key) continue;
        const parts = key.split("/");
        if (parts.length !== 4) continue;
        const [owner, repo, kind, numStr] = parts;
        if (kind !== "pull" && kind !== "issues") continue;

        const existing = ghLinkStateCache.get(key);
        if (existing) {
          applyGitHubLinkIcon(anchor, kind, existing.state);
          if (existing.state === "open" || existing.state === "draft") {
            hasNonTerminal = true;
          }
        } else {
          hasNonTerminal = true;
        }

        const fresh = forceRefreshOpen
          ? existing &&
            (existing.state === "merged" || existing.state === "closed")
            ? existing.state
            : null
          : getFreshCachedState(key);

        if (!fresh && !seen.has(key) && toFetch.length < 25) {
          seen.add(key);
          const num = Number(numStr);
          if (Number.isInteger(num) && num > 0) {
            toFetch.push({ key, owner, repo, kind, number: num });
          }
        }
      }

      if (toFetch.length > 0) {
        void fetch("/api/github/link-status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            links: toFetch.map(({ owner, repo, kind, number }) => ({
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
            const now = Date.now();
            for (const [key, state] of Object.entries(data.states)) {
              ghLinkStateCache.set(key, { state, fetchedAt: now });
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
      }

      return hasNonTerminal;
    };

    const hasOpen = syncLinkStates(false);
    if (!hasOpen) {
      return () => {
        cancelled = true;
      };
    }

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === "visible") {
        syncLinkStates(true);
      }
    };

    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        const stillHasOpen = syncLinkStates(false);
        if (!stillHasOpen) {
          window.clearInterval(interval);
        }
      }
    }, OPEN_LINK_POLL_INTERVAL_MS);

    window.addEventListener("focus", handleVisibilityOrFocus);
    document.addEventListener("visibilitychange", handleVisibilityOrFocus);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener("focus", handleVisibilityOrFocus);
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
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
