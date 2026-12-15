"use client";

import {
  BarChart3,
  Calendar,
  Download,
  FileSpreadsheet,
  FileText,
  Presentation,
} from "lucide-react";
import { useCallback, useMemo } from "react";
import type { ToolRenderState } from "@/app/lib/render-tool";
import type { WebAgentUIToolPart } from "@/app/types";
import { ToolLayout } from "../tool-layout";

interface ArtifactOutput {
  success?: boolean;
  kind?: "xlsx" | "docx" | "pptx" | "pdf" | "ics";
  title?: string;
  filename?: string;
  mimeType?: string;
  bytes?: number;
  summaryDetail?: string;
  base64?: string;
  error?: string;
}

interface DiagramOutput {
  success?: boolean;
  kind?: "bar" | "line" | "kpi_grid" | "timeline";
  title?: string;
  itemCount?: number;
  svg?: string;
  error?: string;
}

function formatBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function ArtifactKindIcon({ kind }: { kind?: ArtifactOutput["kind"] }) {
  switch (kind) {
    case "xlsx":
      return (
        <FileSpreadsheet className="size-3.5 shrink-0" strokeWidth={1.6} />
      );
    case "pptx":
      return <Presentation className="size-3.5 shrink-0" strokeWidth={1.6} />;
    case "ics":
      return <Calendar className="size-3.5 shrink-0" strokeWidth={1.6} />;
    default:
      return <FileText className="size-3.5 shrink-0" strokeWidth={1.6} />;
  }
}

export function ArtifactToolRenderer({
  part,
  state,
}: {
  part: WebAgentUIToolPart;
  state: ToolRenderState;
}) {
  const input = (part.input ?? {}) as Partial<ArtifactOutput>;
  const output = (part.output ?? {}) as ArtifactOutput;
  const kind = output.kind ?? input.kind;
  const title = output.title ?? input.title ?? "Artifact";
  const filename =
    output.filename ?? input.filename ?? `artifact.${kind ?? "bin"}`;
  const mimeType = output.mimeType ?? "application/octet-stream";

  const handleDownload = useCallback(() => {
    if (!output.base64) return;
    try {
      const binary = window.atob(output.base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error("Failed to download artifact:", err);
    }
  }, [filename, mimeType, output.base64]);

  const card =
    output.success && output.base64 ? (
      <div className="mt-2 flex items-center justify-between gap-3 rounded-lg border border-border/80 bg-card/60 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="grid size-8 shrink-0 place-items-center rounded-md border border-border/70 bg-muted/40 text-foreground">
            <ArtifactKindIcon kind={kind} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate text-xs font-medium text-foreground">
                {title}
              </span>
              {kind ? (
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
                  {kind}
                </span>
              ) : null}
            </div>
            <p className="truncate text-[11px] text-muted-foreground">
              {filename}
              {output.bytes ? ` · ${formatBytes(output.bytes)}` : ""}
              {output.summaryDetail ? ` · ${output.summaryDetail}` : ""}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={handleDownload}
          className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-border/80 bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted/70"
        >
          <Download className="size-3.5" strokeWidth={1.6} />
          <span>Download</span>
        </button>
      </div>
    ) : null;

  return (
    <ToolLayout
      name="Artifact"
      summary={filename}
      icon={<ArtifactKindIcon kind={kind} />}
      meta={
        output.success
          ? [kind?.toUpperCase(), formatBytes(output.bytes)]
              .filter(Boolean)
              .join(" · ")
          : undefined
      }
      state={state}
    >
      {card}
    </ToolLayout>
  );
}

export function DiagramToolRenderer({
  part,
  state,
}: {
  part: WebAgentUIToolPart;
  state: ToolRenderState;
}) {
  const input = (part.input ?? {}) as Partial<DiagramOutput>;
  const output = (part.output ?? {}) as DiagramOutput;
  const title = output.title ?? input.title ?? "Diagram";
  const kind = output.kind ?? input.kind;

  const svgDataUri = useMemo(() => {
    if (!output.svg) return null;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(output.svg)}`;
  }, [output.svg]);

  const handleDownloadSvg = useCallback(() => {
    if (!output.svg) return;
    const blob = new Blob([output.svg], {
      type: "image/svg+xml;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const slug =
      title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 60) || "diagram";
    a.href = url;
    a.download = `${slug}.svg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }, [output.svg, title]);

  return (
    <ToolLayout
      name="Diagram"
      summary={title}
      icon={<BarChart3 className="size-3.5 shrink-0" strokeWidth={1.6} />}
      meta={kind ? kind.replace("_", " ") : undefined}
      state={state}
    >
      {svgDataUri ? (
        <div className="mt-2 overflow-hidden rounded-lg border border-border/80 bg-zinc-950">
          <div className="flex items-center justify-between border-b border-zinc-800/80 px-3 py-1.5">
            <span className="truncate text-[11px] font-medium text-zinc-300">
              {title}
            </span>
            <button
              type="button"
              onClick={handleDownloadSvg}
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded px-2 text-[11px] text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
            >
              <Download className="size-3" strokeWidth={1.6} />
              <span>SVG</span>
            </button>
          </div>
          <div className="p-2">
            {/* biome-ignore lint/performance/noImgElement: Inline SVG data URI from diagram_render tool */}
            <img
              src={svgDataUri}
              alt={title}
              className="block h-auto w-full rounded"
            />
          </div>
        </div>
      ) : null}
    </ToolLayout>
  );
}
