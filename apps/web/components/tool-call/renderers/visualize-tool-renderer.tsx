"use client";

import { Download, Loader2, Maximize2, Minimize2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ToolRenderState } from "@/app/lib/render-tool";
import type { WebAgentUIToolPart } from "@/app/types";
import { cn } from "@/lib/utils";

interface VisualizeToolRendererProps {
  part: WebAgentUIToolPart;
  state: ToolRenderState;
  onApprove?: (id: string) => void;
  onDeny?: (id: string, reason?: string) => void;
}

interface VisualizePayload {
  title?: string;
  description?: string | null;
  kind?: "diagram" | "chart" | "dashboard" | "simulation" | "ui";
  html?: string;
  height?: number;
  filePath?: string | null;
}

function buildThemedSrcDoc(rawHtml: string, isDark: boolean): string {
  const trimmed = rawHtml.trim();
  const themeStyle = `
<style data-entry-theme-sync>
  :root {
    color-scheme: ${isDark ? "dark" : "light"};
  }
  html, body {
    margin: 0;
    padding: 0;
    font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: ${isDark ? "#0f1115" : "#ffffff"};
    color: ${isDark ? "#e5e7eb" : "#111827"};
  }
</style>`;

  if (/<html[\s>]/i.test(trimmed)) {
    if (/<head[\s>]/i.test(trimmed)) {
      return trimmed.replace(/<head([\s>])/i, `<head$1${themeStyle}`);
    }
    return trimmed.replace(
      /<html([\s>])/i,
      `<html$1<head>${themeStyle}</head>`,
    );
  }

  return `<!DOCTYPE html>
<html lang="en" class="${isDark ? "dark" : ""}" data-theme="${isDark ? "dark" : "light"}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  ${themeStyle}
</head>
<body>
  ${trimmed}
</body>
</html>`;
}

function slugifyFilename(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${slug || "visualization"}.html`;
}

export function VisualizeToolRenderer({
  part,
  state,
}: VisualizeToolRendererProps) {
  const input = (part.input ?? {}) as VisualizePayload;
  const output = (part.output ?? {}) as VisualizePayload;

  const title = output.title || input.title || "Visualization";
  const html = output.html || input.html || "";
  const height = Math.min(
    760,
    Math.max(220, Number(output.height ?? input.height ?? 460)),
  );

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isDark, setIsDark] = useState(false);

  useEffect(() => {
    const root = document.documentElement;
    const syncTheme = () => setIsDark(root.classList.contains("dark"));
    syncTheme();

    const observer = new MutationObserver(syncTheme);
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!isFullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isFullscreen]);

  const srcDoc = useMemo(
    () => (html ? buildThemedSrcDoc(html, isDark) : ""),
    [html, isDark],
  );

  const isStreamingInput =
    state.running ||
    part.state === "input-streaming" ||
    part.state === "input-available";

  const handleDownload = () => {
    if (!srcDoc) return;
    const blob = new Blob([srcDoc], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = slugifyFilename(title);
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  };

  const cardBody = (
    <div
      className={cn(
        "overflow-hidden rounded-xl border border-border/70 bg-card",
        isFullscreen && "flex h-full w-full flex-col rounded-none border-0",
      )}
    >
      {/* Calm minimal header: title on left, Download + Fullscreen on right */}
      <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3.5 py-2">
        <span className="truncate text-xs font-medium text-foreground">
          {title}
        </span>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={handleDownload}
            disabled={!srcDoc}
            aria-label="Download HTML"
            title="Download HTML"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground disabled:opacity-40"
          >
            <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
          </button>

          <button
            type="button"
            onClick={() => setIsFullscreen((prev) => !prev)}
            disabled={!srcDoc}
            aria-label={isFullscreen ? "Exit fullscreen" : "Expand fullscreen"}
            title={isFullscreen ? "Exit fullscreen" : "Expand fullscreen"}
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground disabled:opacity-40"
          >
            {isFullscreen ? (
              <Minimize2 className="h-3.5 w-3.5" strokeWidth={1.5} />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.5} />
            )}
          </button>
        </div>
      </div>

      {/* Preview body */}
      {isStreamingInput && !html ? (
        <div
          className="flex flex-col items-center justify-center gap-2 bg-muted/15 px-4 text-center"
          style={{ height: `${Math.min(height, 240)}px` }}
        >
          <Loader2
            className="h-4 w-4 animate-spin text-muted-foreground"
            strokeWidth={1.5}
          />
          <p className="text-xs text-muted-foreground">
            Rendering visualization…
          </p>
        </div>
      ) : (
        <iframe
          key={isDark ? "dark" : "light"}
          title={title}
          srcDoc={srcDoc}
          sandbox="allow-scripts"
          className={cn(
            "block w-full border-0 bg-background",
            isFullscreen && "flex-1",
          )}
          style={isFullscreen ? undefined : { height: `${height}px` }}
        />
      )}
    </div>
  );

  if (isFullscreen) {
    return (
      <div className="fixed inset-0 z-50 bg-background/95 p-3 backdrop-blur-xs sm:p-5">
        <div className="h-full w-full overflow-hidden rounded-xl border border-border shadow-2xl">
          {cardBody}
        </div>
      </div>
    );
  }

  return <div className="my-2 w-full">{cardBody}</div>;
}
