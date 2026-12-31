"use client";

import { publicImagePageUrl } from "@entry-agents/agent/web-image-results";

import { Globe, Search } from "lucide-react";
import { useState } from "react";
import type { ToolRendererProps } from "@/app/lib/render-tool";
import { ToolLayout } from "../tool-layout";
import { WebImageGallery } from "./web-image-gallery";

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function SiteFavicon({ host }: { host: string }) {
  const [failed, setFailed] = useState(false);
  if (!host || failed) {
    return <Globe className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  return (
    /* oxlint-disable @next/next/no-img-element */
    <img
      src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=32`}
      alt=""
      width={14}
      height={14}
      loading="lazy"
      onError={() => setFailed(true)}
      className="size-3.5 shrink-0 rounded-full object-contain"
    />
  );
}

const INITIAL_VISIBLE_PILLS = 3;

export function SearchRenderer({
  part,
  state,
  onApprove,
  onDeny,
}: ToolRendererProps<"tool-web_search">) {
  const [showAll, setShowAll] = useState(false);
  const input = part.input;
  const queries = input?.queries ?? [];
  const summary =
    queries.length > 0 ? queries.join(" • ") : (input?.objective ?? "...");

  const output = part.state === "output-available" ? part.output : undefined;
  const imageMode = input?.mode === "images";
  const results =
    output?.success === true
      ? imageMode
        ? Array.isArray(output.results)
          ? output.results.filter(
              (result) => result && publicImagePageUrl(result.url),
            )
          : []
        : output.results
      : undefined;
  const images =
    output?.success === true && imageMode
      ? Array.isArray(output.images)
        ? output.images
        : []
      : undefined;
  const outputError =
    output?.success === false ? (output.error ?? "Search failed") : undefined;

  const mergedState = outputError
    ? { ...state, error: state.error ?? outputError }
    : state;

  const meta =
    imageMode && images !== undefined
      ? `${images.length} ${images.length === 1 ? "image" : "images"}`
      : results !== undefined
        ? `${results.length} ${results.length === 1 ? "site" : "sites"}`
        : undefined;

  const visibleResults =
    results && !showAll ? results.slice(0, INITIAL_VISIBLE_PILLS) : results;
  const hiddenCount =
    results && !showAll
      ? Math.max(0, results.length - INITIAL_VISIBLE_PILLS)
      : 0;

  const expandedContent =
    visibleResults && visibleResults.length > 0 ? (
      <div className="flex flex-wrap items-center gap-1.5 py-1">
        {visibleResults.map((result, i) => {
          const host = hostOf(result.url);
          return (
            <a
              key={`${result.url}-${i}`}
              href={result.url}
              target="_blank"
              rel="noopener noreferrer"
              title={result.title || result.url}
              className="inline-flex max-w-[220px] items-center gap-1.5 rounded-full border border-border/60 bg-muted/60 px-2.5 py-1 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted"
            >
              {imageMode ? (
                <Globe className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <SiteFavicon host={host} />
              )}
              <span className="truncate">
                {host || result.title || result.url}
              </span>
            </a>
          );
        })}
        {hiddenCount > 0 ? (
          <button
            type="button"
            onClick={() => setShowAll(true)}
            className="inline-flex items-center rounded-full border border-border/60 bg-muted/40 px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground"
          >
            {hiddenCount} more
          </button>
        ) : null}
      </div>
    ) : undefined;

  return (
    <ToolLayout
      name={imageMode ? "Image search" : "Search"}
      icon={<Search className="h-3.5 w-3.5" />}
      summary={summary}
      summaryClassName="font-mono"
      meta={meta}
      state={mergedState}
      expandedContent={expandedContent}
      onApprove={onApprove}
      onDeny={onDeny}
    >
      {images !== undefined ? <WebImageGallery images={images} /> : null}
    </ToolLayout>
  );
}
