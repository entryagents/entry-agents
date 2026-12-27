export function managedRunStatus(status: string | null) {
  const value = status === null ? "idle" : status;
  const label =
    value === "auto_paused"
      ? "Auto-paused"
      : value === "skipped_insufficient_credits"
        ? "Skipped · no credits"
        : value.charAt(0).toUpperCase() + value.slice(1).replaceAll("_", " ");
  const tone =
    value === "completed" || value === "succeeded" || value === "active"
      ? "success"
      : value === "running" ||
          value === "queued" ||
          value === "skipped_insufficient_credits"
        ? "warning"
        : value === "failed" || value === "auto_paused"
          ? "error"
          : "neutral";
  return { label, tone } as const;
}

export function formatManagedDuration(ms: number | null): string | null {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) {
    const minutes = Math.floor(seconds / 60);
    const remaining = seconds % 60;
    return remaining === 0 ? `${minutes}m` : `${minutes}m ${remaining}s`;
  }
  const minutes = Math.round(ms / 60000);
  const hours = Math.floor(minutes / 60);
  const remaining = minutes % 60;
  return remaining === 0 ? `${hours}h` : `${hours}h ${remaining}m`;
}

/** Same management policy as the existing gated hub. Safe cleanup is
 * independent of permission to start new billable work. */
export function automationRowActions(input: {
  allowed: boolean;
  status: "active" | "paused" | "auto_paused";
  busy: boolean;
  hasActiveRun: boolean;
}) {
  return {
    run: input.allowed && !input.busy && !input.hasActiveRun,
    toggle: !input.busy && (input.allowed || input.status === "active"),
    edit: !input.busy && (input.allowed || input.status !== "active"),
    delete: !input.busy && input.status !== "active" && !input.hasActiveRun,
  };
}

export function canRequestReview(input: {
  allowed: boolean;
  prNumber: number | null;
  triggering: boolean;
  prState?: string;
  hasActiveRun: boolean;
}) {
  return Boolean(
    input.allowed &&
    input.prNumber &&
    input.prNumber > 0 &&
    Number.isSafeInteger(input.prNumber) &&
    !input.triggering &&
    (input.prState === undefined ||
      input.prState === "open" ||
      input.prState === "draft") &&
    !input.hasActiveRun,
  );
}

export function canEditReviewToggle(
  allowed: boolean,
  field: string,
  currentValue: boolean,
) {
  return (
    allowed ||
    (field !== "enabled" && field !== "triggerOnMention") ||
    currentValue
  );
}

export function canSaveReviewSettings(
  allowed: boolean,
  enabled: boolean,
  triggerOnMention: boolean,
  saving: boolean,
) {
  return !saving && (allowed || (!enabled && !triggerOnMention));
}
