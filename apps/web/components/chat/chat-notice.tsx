"use client";

import { CircleAlert, Info, X, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** Common quiet status row for the transcript and composer. Expected stops
 * are not errors, and even recoverable failures need no red background. */
export const chatNoticeActionClass =
  "inline-flex min-h-9 items-center justify-center rounded-md px-2 text-xs font-medium text-foreground underline-offset-4 hover:bg-muted hover:underline focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50";

export function ChatNotice({
  title,
  detail,
  action,
  onDismiss,
  dismissLabel = "Dismiss notice",
  kind = "status",
  icon: Icon = kind === "error" ? CircleAlert : Info,
  iconClassName,
  className,
  inline = false,
  bare = false,
  compactText = false,
}: {
  title: ReactNode;
  detail?: ReactNode;
  action?: ReactNode;
  onDismiss?: () => void;
  dismissLabel?: string;
  kind?: "status" | "error";
  icon?: LucideIcon;
  iconClassName?: string;
  className?: string;
  /** Composer overlay already has its own card and border. */
  inline?: boolean;
  /** A lone passive activity label needs no separate card. */
  bare?: boolean;
  /** Let short status text share a narrow row with its actions. */
  compactText?: boolean;
}) {
  return (
    <div
      role={kind === "error" ? "alert" : "status"}
      data-chat-notice={kind}
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-2.5 py-1.5 text-xs leading-relaxed text-muted-foreground",
        inline
          ? "border-b border-border"
          : bare
            ? "px-0 py-0"
            : "rounded-md border border-border/65",
        className,
      )}
    >
      <div
        className={cn(
          "flex min-w-0 flex-1 items-start gap-2",
          compactText ? "basis-24" : "basis-44",
        )}
      >
        <Icon
          aria-hidden="true"
          className={cn("mt-0.5 size-3.5 shrink-0", iconClassName)}
          strokeWidth={1.75}
        />
        <div className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
          <span className="font-medium text-foreground">{title}</span>
          {detail != null && (
            <span className="ml-1.5 text-muted-foreground">{detail}</span>
          )}
        </div>
      </div>
      {action && (
        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1">
          {action}
        </div>
      )}
      {onDismiss && (
        <button
          type="button"
          aria-label={dismissLabel}
          onClick={onDismiss}
          className="ml-auto inline-flex size-9 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
