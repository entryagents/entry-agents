"use client";

import type { GenerateImageToolOutput } from "@entry-agents/agent";
import {
  AlertCircle,
  Download,
  ExternalLink,
  ImageIcon,
  Loader2,
} from "lucide-react";
import type { WebAgentUIToolPart } from "@/app/types";
import type { ToolRenderState } from "@/app/lib/render-tool";

interface GenerateImageToolRendererProps {
  part: WebAgentUIToolPart;
  state: ToolRenderState;
}

export function GenerateImageToolRenderer({
  part,
  state,
}: GenerateImageToolRendererProps) {
  const input =
    typeof part.input === "object" && part.input !== null
      ? (part.input as {
          prompt?: string;
          aspectRatio?: string;
          filename?: string;
        })
      : {};
  const output =
    typeof part.output === "object" && part.output !== null
      ? (part.output as GenerateImageToolOutput)
      : null;

  const isRunning = state.running;
  const promptText = output?.prompt || input.prompt || "Generating image";
  const aspectRatio = output?.aspectRatio || input.aspectRatio || "1:1";

  if (isRunning) {
    return (
      <div className="my-2 overflow-hidden rounded-xl border border-border/60 bg-card/50 p-3">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin text-foreground/70" />
          <span className="font-medium text-foreground">Generating image</span>
          <span className="text-muted-foreground/70">· {aspectRatio}</span>
        </div>
        <p className="mt-1.5 line-clamp-2 text-xs text-muted-foreground">
          {promptText}
        </p>
      </div>
    );
  }

  if (!output?.success || !output.url) {
    // Old persisted outputs may include provider configuration or credentials.
    // Never display arbitrary tool error text, even for a historical chat.
    const errorMessage =
      "Image generation is temporarily unavailable. Please try again later.";
    return (
      <div className="my-2 rounded-xl border border-destructive/30 bg-destructive/5 p-3">
        <div className="flex items-center gap-2 text-xs font-medium text-destructive">
          <AlertCircle className="size-3.5 shrink-0" />
          <span>Image generation failed</span>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">{errorMessage}</p>
      </div>
    );
  }

  const downloadName =
    input.filename ||
    output.filePath?.split("/").pop() ||
    "generated-image.png";

  return (
    <div className="my-2 max-w-xl overflow-hidden rounded-xl border border-border/70 bg-card">
      <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <ImageIcon
            className="size-3.5 shrink-0 text-muted-foreground"
            strokeWidth={1.75}
          />
          <span className="truncate font-medium text-foreground">
            Generated image
          </span>
          <span className="shrink-0 text-muted-foreground/70">
            {output.size?.replace("x", "×") || aspectRatio}
          </span>
          {typeof output.costUsd === "number" &&
            Number.isFinite(output.costUsd) &&
            output.costUsd > 0 && (
              <span className="shrink-0 text-muted-foreground tabular-nums">
                $
                {output.costUsd
                  .toFixed(6)
                  .replace(/0+$/, "")
                  .replace(/\.$/, "")}
              </span>
            )}
          {output.filePath ? (
            <span className="hidden truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground sm:inline">
              {output.filePath}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <a
            href={output.url}
            download={downloadName}
            className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            title="Download image"
          >
            <Download className="size-3.5" strokeWidth={1.75} />
            <span className="hidden sm:inline">Download</span>
          </a>
          <a
            href={output.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            title="Open full size"
            aria-label="Open full size"
          >
            <ExternalLink className="size-3.5" strokeWidth={1.75} />
          </a>
        </div>
      </div>

      <div className="bg-muted/30">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={output.url}
          alt={promptText}
          className="max-h-[480px] w-full object-contain"
          loading="lazy"
        />
      </div>

      <div className="border-t border-border/60 px-3 py-2">
        <p className="line-clamp-2 text-xs text-muted-foreground">
          {promptText}
        </p>
      </div>
    </div>
  );
}
