"use client";

import { ArrowRight, X, Zap } from "lucide-react";
import { useEffect, useState } from "react";

interface FreePromptNudgeChipProps {
  /** Only render/fetch when the user is on the Free plan. */
  isFreePlan: boolean;
  /** Re-check counter whenever the user completes a turn. */
  turnCountSignal?: number;
  /** Opens the warm Free -> Sprint Weekly ($1.50/7d) modal. */
  onOpenUpgrade: () => void;
}

function getTodayUtcKey(): string {
  const now = new Date();
  return `entry:free-nudge-dismissed:${now.getUTCFullYear()}-${now.getUTCMonth() + 1}-${now.getUTCDate()}`;
}

export function FreePromptNudgeChip({
  isFreePlan,
  turnCountSignal = 0,
  onOpenUpgrade,
}: FreePromptNudgeChipProps) {
  const [remaining, setRemaining] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (!isFreePlan) {
      setRemaining(null);
      return;
    }

    try {
      if (window.localStorage.getItem(getTodayUtcKey()) === "1") {
        setDismissed(true);
        return;
      }
    } catch {
      // Ignore storage errors in private browsing
    }

    let cancelled = false;
    fetch("/api/billing/me", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: {
            plan?: string;
            dailyPromptLimit?: number | null;
            dailyPromptsUsed?: number | null;
          } | null,
        ) => {
          if (cancelled || !data) return;
          if (
            data.plan === "free" &&
            typeof data.dailyPromptLimit === "number" &&
            typeof data.dailyPromptsUsed === "number"
          ) {
            setRemaining(
              Math.max(0, data.dailyPromptLimit - data.dailyPromptsUsed),
            );
          } else {
            setRemaining(null);
          }
        },
      )
      .catch(() => {
        // Non-fatal
      });

    return () => {
      cancelled = true;
    };
  }, [isFreePlan, turnCountSignal]);

  if (!isFreePlan || dismissed || remaining !== 1) {
    return null;
  }

  return (
    <div className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
      <button
        type="button"
        onClick={onOpenUpgrade}
        className="flex min-w-0 flex-1 items-center gap-1.5 text-left transition-colors hover:text-foreground"
      >
        <Zap
          className="h-3.5 w-3.5 shrink-0 text-emerald-500"
          strokeWidth={1.75}
          aria-hidden="true"
        />
        <span className="truncate tabular-nums">
          <span className="font-medium text-foreground">
            1 free prompt left today
          </span>
          <span className="mx-1.5 text-border">·</span>
          <span className="font-medium text-emerald-600 dark:text-emerald-400">
            Unlock 7 days of Sprint for $1.50
          </span>
        </span>
        <ArrowRight
          className="h-3 w-3 shrink-0 text-emerald-600 dark:text-emerald-400"
          strokeWidth={1.75}
          aria-hidden="true"
        />
      </button>
      <button
        type="button"
        onClick={() => {
          setDismissed(true);
          try {
            window.localStorage.setItem(getTodayUtcKey(), "1");
          } catch {
            // Ignore storage errors
          }
        }}
        className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        aria-label="Dismiss reminder for today"
      >
        <X className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
      </button>
    </div>
  );
}
