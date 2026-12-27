import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { managedRunStatus } from "./managed-hub-model";
import "./managed-hub.css";

export function ManagedRunStatus({ status }: { status: string | null }) {
  const { label, tone } = managedRunStatus(status);
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-foreground">
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          tone === "success"
            ? "bg-emerald-500"
            : tone === "warning"
              ? "bg-amber-500"
              : tone === "error"
                ? "bg-destructive"
                : "bg-muted-foreground/50",
        )}
      />
      <span
        className={
          tone === "error"
            ? "text-destructive"
            : tone === "warning"
              ? "text-amber-700 dark:text-amber-400"
              : undefined
        }
      >
        {label}
      </span>
    </span>
  );
}

export function ManagedHubNotice({
  title,
  children,
  action,
  error = false,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  error?: boolean;
}) {
  return (
    <div
      role={error ? "alert" : "status"}
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-3 text-sm",
        error
          ? "border-destructive/25 bg-background"
          : "border-border bg-muted/25",
      )}
    >
      <div className="min-w-0 flex-1">
        <p
          className={cn(
            "font-medium",
            error ? "text-destructive" : "text-foreground",
          )}
        >
          {title}
        </p>
        {children ? (
          <div className="mt-1 break-words text-xs leading-relaxed text-muted-foreground">
            {children}
          </div>
        ) : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}
