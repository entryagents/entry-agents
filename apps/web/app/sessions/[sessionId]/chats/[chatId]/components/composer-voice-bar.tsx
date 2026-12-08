"use client";

import { Check, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { RecordingState } from "@/hooks/use-audio-recording";
import { cn } from "@/lib/utils";

interface ComposerVoiceBarProps {
  state: RecordingState;
  elapsedSeconds: number;
  audioLevels: number[];
  onCancel: () => void;
  onConfirm: () => void;
}

function formatDuration(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function ComposerVoiceBar({
  state,
  elapsedSeconds,
  audioLevels,
  onCancel,
  onConfirm,
}: ComposerVoiceBarProps) {
  const isProcessing = state === "processing";

  return (
    <div
      className="flex h-10 items-center justify-between gap-2 px-3 pb-2"
      role="status"
      aria-live="polite"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5 rounded-xl border border-border/60 bg-muted/40 px-3 py-1.5">
        <div className="flex shrink-0 items-center gap-2">
          {isProcessing ? (
            <Loader2
              className="size-3.5 animate-spin text-muted-foreground"
              strokeWidth={1.75}
            />
          ) : (
            <span
              className="size-2 shrink-0 rounded-full bg-red-500"
              aria-hidden="true"
            />
          )}
          <span className="text-xs font-medium text-foreground">
            {isProcessing ? "Transcribing" : "Listening"}
          </span>
        </div>

        <div
          className="flex h-5 min-w-0 flex-1 items-center justify-center gap-[3px] overflow-hidden"
          aria-hidden="true"
        >
          {audioLevels.map((level, idx) => {
            const clamped = isProcessing
              ? 0.14
              : Math.max(0.14, Math.min(1, level));
            const heightPx = Math.round(4 + clamped * 16);
            return (
              <span
                key={idx}
                className={cn(
                  "w-[2px] shrink-0 rounded-full transition-[height,background-color] duration-75 ease-[cubic-bezier(0.22,1,0.36,1)]",
                  isProcessing
                    ? "bg-muted-foreground/35"
                    : level > 0.18
                      ? "bg-foreground/85"
                      : "bg-muted-foreground/40",
                )}
                style={{ height: `${heightPx}px` }}
              />
            );
          })}
        </div>

        <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
          {formatDuration(elapsedSeconds)}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={onCancel}
          disabled={isProcessing}
          aria-label="Cancel voice input"
          className="h-8 w-8 rounded-full text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
        >
          <X className="size-4" strokeWidth={1.75} />
        </Button>
        <Button
          type="button"
          size="icon"
          onClick={onConfirm}
          disabled={isProcessing}
          aria-label="Finish voice input"
          className="h-8 w-8 rounded-full bg-primary text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-40"
        >
          {isProcessing ? (
            <Loader2 className="size-4 animate-spin" strokeWidth={1.75} />
          ) : (
            <Check className="size-4" strokeWidth={2} />
          )}
        </Button>
      </div>
    </div>
  );
}
