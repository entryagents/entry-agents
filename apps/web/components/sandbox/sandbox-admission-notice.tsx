"use client";

import { Clock3, Loader2, ShieldAlert } from "lucide-react";
import {
  ChatNotice,
  chatNoticeActionClass,
} from "@/components/chat/chat-notice";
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
  const detail = waiting
    ? workerStartFailed
      ? "Request saved. Retry to start the worker."
      : admission.position > 0
        ? `Queue position: ${admission.position}`
        : undefined
    : uncertain
      ? "No replacement will start until verified."
      : undefined;
  return (
    <ChatNotice
      bare={!waiting && !uncertain && !statusError && !cancelError}
      icon={waiting ? Clock3 : uncertain ? ShieldAlert : Loader2}
      iconClassName={!waiting && !uncertain ? "animate-spin" : undefined}
      title={
        waiting
          ? "Waiting for workspace"
          : uncertain
            ? "Workspace needs verification"
            : "Starting workspace"
      }
      detail={
        detail || statusError || cancelError ? (
          <>
            {detail}
            {(statusError || cancelError) && (
              <span className="block mt-0.5">{cancelError || statusError}</span>
            )}
          </>
        ) : undefined
      }
      action={
        waiting ? (
          <>
            {onRetry && (
              <button
                type="button"
                className={chatNoticeActionClass}
                disabled={retrying || cancelling}
                onClick={() => onRetry(admission.queueId)}
              >
                {retrying ? "Retrying…" : "Retry request"}
              </button>
            )}
            <button
              type="button"
              className={chatNoticeActionClass}
              disabled={cancelling || retrying}
              onClick={onCancel}
            >
              {cancelling ? "Cancelling…" : "Cancel"}
            </button>
          </>
        ) : undefined
      }
    />
  );
}
