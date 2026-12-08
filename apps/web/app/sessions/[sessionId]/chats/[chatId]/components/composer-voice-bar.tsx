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
      className="flex items-center gap-3 px-3 pb-2"
      role="status"
      aria-live="polite"
      aria-label={isProcessing ? "Finalizing transcription" : "Voice recording"}
    >
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={onCancel}
        disabled={isProcessing}
        aria-label="Cancel voice input"
        className="h-8 w-8 shrink-0 rounded-full text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
      >
        <X className="size-4" strokeWidth={1.75} />
      </Button>

      <div
        className="flex h-8 min-w-0 flex-1 items-center justify-center gap-[3px] overflow-hidden"
        aria-hidden="true"
      >
        {audioLevels.map((level, idx) => {
          const normalized = isProcessing
            ? 0.08
            : Math.max(0.08, Math.min(1, level));
          const heightPx = Math.round(3 + normalized * 21);
          return (
            <span
              key={idx}
              className={cn(
                "w-[2px] shrink-0 rounded-full transition-[height,background-color] duration-75 ease-[cubic-bezier(0.22,1,0.36,1)]",
                isProcessing
                  ? "bg-muted-foreground/30"
                  : level > 0.12
                    ? "bg-foreground/85"
                    : "bg-foreground/20",
              )}
              style={{ height: `${heightPx}px` }}
            />
          );
        })}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {formatDuration(elapsedSeconds)}
        </span>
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
