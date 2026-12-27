"use client";

import { Clock3, Loader2, ShieldAlert } from "lucide-react";
import type { WorkspaceAdmission } from "./sandbox-admission-client";

export function SandboxAdmissionNotice({
  admission,
  workerStartFailed,
  statusError,
  cancelling,
  cancelError,
  onCancel,
  onRetry,
  retrying = false,
}: {
  admission: WorkspaceAdmission;
  workerStartFailed: boolean;
  statusError: string | null;
  cancelling: boolean;
  cancelError: string | null;
  onCancel: () => void;
  onRetry?: (queueId: string) => void;
  retrying?: boolean;
}) {
  const waiting = admission.status === "waiting";
  const uncertain = admission.status === "uncertain";
  return (
    <section
      role="status"
      aria-live="polite"
      className="rounded-lg border border-border bg-background px-3 py-2 text-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-[12rem] flex-1 items-start gap-2">
          {waiting ? (
            <Clock3
              aria-hidden="true"
              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
            />
          ) : uncertain ? (
            <ShieldAlert
              aria-hidden="true"
              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
            />
          ) : (
            <Loader2
              aria-hidden="true"
              className="mt-0.5 size-4 shrink-0 animate-spin text-muted-foreground"
            />
          )}
          <div className="min-w-0">
            <p className="font-medium">
              {waiting
                ? "Waiting for a workspace"
                : uncertain
                  ? "Workspace allocation needs verification"
                  : "Starting your workspace"}
            </p>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              {waiting
                ? workerStartFailed
                  ? "Your request is saved. The background worker could not start; retry this request."
                  : `Your existing workspaces stay running.${admission.position > 0 ? ` Queue position: ${admission.position}.` : ""}`
                : uncertain
                  ? "Entry will not create a replacement until the existing allocation is verified."
                  : "Capacity is reserved. Entry is preparing the workspace."}
            </p>
          </div>
        </div>
        {waiting && (
          <div className="flex shrink-0 items-center gap-2">
            {onRetry && (
              <button
                type="button"
                className="min-h-9 rounded-md border border-border px-2.5 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
                disabled={retrying || cancelling}
                onClick={() => onRetry(admission.queueId)}
              >
                {retrying ? "Retrying…" : "Retry request"}
              </button>
            )}
            <button
              type="button"
              className="min-h-9 rounded-md px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
              disabled={cancelling || retrying}
              onClick={onCancel}
            >
              {cancelling ? "Cancelling…" : "Cancel"}
            </button>
          </div>
        )}
      </div>
      {(statusError || cancelError) && (
        <p className="mt-2 pl-6 text-xs text-muted-foreground">
          {cancelError || statusError}
        </p>
      )}
    </section>
  );
}
