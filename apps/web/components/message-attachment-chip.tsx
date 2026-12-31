"use client";

import { Expand } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

interface MessageAttachmentChipProps {
  url: string;
  filename?: string;
  className?: string;
  variant?: "thumbnail" | "preview";
}

/**
 * Compact attachment thumbnail and a bounded, uncropped user-message
 * preview. Both open the same responsive, keyboard-accessible viewer.
 * The default remains a small chip for callers outside the user timeline.
 */
export function MessageAttachmentChip({
  url,
  filename,
  className,
  variant = "thumbnail",
}: MessageAttachmentChipProps) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <button
          type="button"
          className={cn(
            "group relative flex shrink-0 items-center justify-center overflow-hidden rounded-[10px] ring-1 ring-border/70 bg-muted transition-opacity hover:opacity-90",
            variant === "preview"
              ? "min-h-11 min-w-11 w-fit max-w-[min(220px,100%)]"
              : "size-[52px]",
            className,
          )}
          aria-label={`Open ${filename ?? "attached image"} full size`}
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- Data URLs / signed URLs aren't compatible with next/image's optimizer */}
          <img
            src={url}
            alt={filename ?? "Attached image"}
            className={
              variant === "preview"
                ? "block h-auto w-auto max-h-36 max-w-full object-contain"
                : "h-full w-full object-contain"
            }
          />
          <div className="absolute inset-0 flex items-center justify-center bg-black/0 transition-colors group-hover:bg-black/30">
            <Expand className="h-4 w-4 text-white opacity-0 transition-opacity group-hover:opacity-100" />
          </div>
        </button>
      </DialogTrigger>
      <DialogContent
        className="border-none bg-transparent p-0 shadow-none sm:max-w-3xl [&>button]:text-white"
        aria-describedby={undefined}
      >
        <DialogTitle className="sr-only">
          {filename ?? "Attached image"}
        </DialogTitle>
        {/* eslint-disable-next-line @next/next/no-img-element -- Full-size preview of an already-loaded image */}
        <img
          src={url}
          alt={filename ?? "Attached image"}
          className="max-h-[85vh] w-full rounded-lg object-contain"
        />
      </DialogContent>
    </Dialog>
  );
}

interface MessageAttachmentChipRowProps {
  children: React.ReactNode;
  align?: "start" | "end";
}

/** Wraps a row of chips for a single message, wrapping onto new lines. */
export function MessageAttachmentChipRow({
  children,
  align = "end",
}: MessageAttachmentChipRowProps) {
  return (
    <div
      className={cn(
        "flex flex-wrap gap-1.5",
        align === "end" ? "justify-end" : "justify-start",
      )}
    >
      {children}
    </div>
  );
}
