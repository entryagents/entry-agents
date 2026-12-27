import { X } from "lucide-react";
import Link from "next/link";
import type { SandboxCreateErrorDetails } from "./sandbox-create";
import { isSafeHttpUrl, sanitizeInternalRedirect } from "@/lib/redirect-safety";

function isSafeActionUrl(url: string): boolean {
  if (sanitizeInternalRedirect(url, "") === url) {
    return true;
  }

  return isSafeHttpUrl(url);
}

export function SandboxCreateErrorBanner({
  error,
  onDismiss,
  onViewOptions,
}: {
  error: SandboxCreateErrorDetails;
  onDismiss: () => void;
  onViewOptions?: () => void;
}) {
  const actionUrl =
    error.actionUrl && isSafeActionUrl(error.actionUrl)
      ? error.actionUrl
      : null;

  return (
    <div
      role="status"
      className="flex items-start justify-between gap-2 rounded-lg border border-destructive/20 bg-background px-3 py-2 text-xs text-destructive"
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        <span className="min-w-0 break-words">{error.message}</span>
        {onViewOptions && (
          <button
            type="button"
            onClick={onViewOptions}
            className="font-medium underline underline-offset-4"
          >
            View options
          </button>
        )}
        {actionUrl ? (
          <Link
            href={actionUrl}
            className="font-medium underline underline-offset-4 hover:no-underline"
          >
            Reconnect GitHub
          </Link>
        ) : null}
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss workspace notice"
        className="shrink-0 rounded p-1.5 hover:bg-destructive/10"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
