"use client";

import {
  MAX_WEB_IMAGE_RESULTS,
  isExternalImagePreviewUrl,
  publicImageSourceUrl,
  publicImagePageUrl,
  type WebImageResult,
} from "@entry-agents/agent/web-image-results";
import { ExternalLink, ImageIcon } from "lucide-react";
import { useEffect, useState } from "react";

/** Results are attributed to the actual provider source. No server fetch or
 * model-supplied Markdown URL is used. Anonymous CORS and no-referrer can
 * refuse publisher images; preserve their source links instead. */
export function WebImageGallery({ images }: { images: WebImageResult[] }) {
  const [failed, setFailed] = useState<Set<string>>(() => new Set());
  const [activated, setActivated] = useState<Set<string>>(() => new Set());
  const [origin, setOrigin] = useState<string>();
  useEffect(() => setOrigin(window.location.origin), []);
  const seen = new Set<string>();
  const accepted = images.slice(0, MAX_WEB_IMAGE_RESULTS).flatMap((image) => {
    if (!image || typeof image !== "object") return [];
    const src = publicImageSourceUrl(image.imageUrl, true);
    const source = publicImagePageUrl(image.sourcePageUrl);
    if (!src || !source || seen.has(src)) return [];
    seen.add(src);
    return [
      {
        src,
        source,
        key: JSON.stringify([src, source]),
        canLoad: isExternalImagePreviewUrl(src, origin),
        sourceTitle:
          typeof image.sourceTitle === "string"
            ? image.sourceTitle.slice(0, 180)
            : new URL(source).hostname,
        alt:
          typeof image.alt === "string" ? image.alt.slice(0, 200) : undefined,
      },
    ];
  });
  if (!accepted.length)
    return (
      <p className="py-1 text-xs text-muted-foreground">
        No images found. Open the source links to continue.
      </p>
    );
  const needsActivation = accepted.some(
    (image) => image.canLoad && !activated.has(image.key),
  );
  return (
    <div className="my-2 min-w-0">
      {needsActivation ? (
        <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <button
            type="button"
            onClick={() =>
              setActivated(
                new Set(
                  accepted
                    .filter((image) => image.canLoad)
                    .map((image) => image.key),
                ),
              )
            }
            className="rounded-md border border-border bg-card px-2.5 py-1.5 font-medium text-foreground hover:bg-muted"
          >
            Load previews
          </button>
          <span>External sites receive image requests.</span>
        </div>
      ) : null}
      <div
        aria-label="Web image results"
        className="grid min-w-0 grid-cols-2 gap-2"
      >
        {accepted.map((image) => (
          <figure
            key={image.key}
            className="min-w-0 overflow-hidden rounded-xl border border-border/70 bg-card"
          >
            {image.canLoad &&
            activated.has(image.key) &&
            !failed.has(image.key) ? (
              <div className="aspect-video bg-muted/30">
                {/* eslint-disable-next-line @next/next/no-img-element -- explicit public image search, no proxy or credentials */}
                <img
                  src={image.src}
                  alt={
                    image.alt || `Result from ${new URL(image.source).hostname}`
                  }
                  referrerPolicy="no-referrer"
                  crossOrigin="anonymous"
                  loading="lazy"
                  className="h-full w-full object-contain"
                  onError={() =>
                    setFailed((prev) => new Set([...prev, image.key]))
                  }
                />
              </div>
            ) : (
              <div className="flex min-h-10 items-center gap-1.5 px-2 py-2 text-xs text-muted-foreground">
                <ImageIcon className="size-3.5 shrink-0" aria-hidden="true" />
                {activated.has(image.key)
                  ? "Preview unavailable"
                  : "Image source"}
              </div>
            )}
            <figcaption className="min-w-0 border-t border-border/50 p-2 text-xs">
              <a
                href={image.source}
                target="_blank"
                rel="noopener noreferrer"
                title={image.sourceTitle}
                className="flex min-w-0 items-center gap-1"
              >
                <span className="truncate">{image.sourceTitle}</span>
                <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
              </a>
            </figcaption>
          </figure>
        ))}
      </div>
    </div>
  );
}
