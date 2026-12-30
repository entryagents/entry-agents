"use client";

import { Clock3, Loader2, ShieldAlert } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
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
  onCheckStatus,
  retrying = false,
}: {
  admission: WorkspaceAdmission;
  workerStartFailed: boolean;
  statusError: string | null;
  cancelling: boolean;
  cancelError: string | null;
  onCancel: () => void;
  onRetry?: (queueId: string) => void;
  /** Read-only reconciliation. Never starts a worker. */
  onCheckStatus?: () => Promise<unknown>;
  retrying?: boolean;
}) {
  const waiting = admission.status === "waiting";
  const uncertain = admission.status === "uncertain";
  const statusUnavailable = Boolean(statusError);
  const checkingRef = useRef(false);
  const [checking, setChecking] = useState(false);
  const restoreFocusRef = useRef(false);
  const retryButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const checkButtonRef = useCallback((node: HTMLButtonElement | null) => {
    if (!node) return;
    restoreFocusRef.current = false;
    return () => {
      // Record ownership before React removes the focused status action.
      restoreFocusRef.current = node.ownerDocument.activeElement === node;
    };
  }, []);
  useLayoutEffect(() => {
    if (!restoreFocusRef.current || statusUnavailable || !waiting || checking)
      return;
    const target = retryButtonRef.current ?? cancelButtonRef.current;
    if (!target || target.disabled) return;
    restoreFocusRef.current = false;
    // Do not pull the user away from any other control while checking.
    if (target.ownerDocument.activeElement === target.ownerDocument.body)
      target.focus({ preventScroll: true });
  }, [statusUnavailable, waiting, checking, cancelling, retrying, onRetry]);
  const checkStatus = async () => {
    if (!onCheckStatus || checkingRef.current || cancelling || retrying) return;
    checkingRef.current = true;
    setChecking(true);
    try {
      await onCheckStatus();
    } catch {
      // The existing status error remains until a verified GET succeeds.
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  };
  const detail = uncertain
    ? "No replacement will start until verified."
    : statusUnavailable
      ? undefined
      : waiting
        ? workerStartFailed
          ? "Request saved. Retry to start the worker."
          : admission.position > 0
            ? ` Position ${admission.position}`
            : undefined
        : undefined;
  return (
    <ChatNotice
      bare={!waiting && !uncertain && !statusError && !cancelError}
      compactText={
        waiting && !workerStartFailed && !statusUnavailable && !cancelError
      }
      icon={
        statusUnavailable || uncertain
          ? ShieldAlert
          : waiting
            ? Clock3
            : Loader2
      }
      iconClassName={
        !waiting && !uncertain && !statusUnavailable
          ? "animate-spin"
          : undefined
      }
      title={
        uncertain
          ? "Workspace needs verification"
          : statusUnavailable
            ? "Workspace status unavailable"
            : waiting
              ? "Workspace queue"
              : "Starting workspace"
      }
      detail={
        detail || cancelError ? (
          <>
            {detail}
            {cancelError && <span className="block mt-0.5">{cancelError}</span>}
          </>
        ) : undefined
      }
      action={
        waiting || (statusUnavailable && onCheckStatus) ? (
          <>
            {statusUnavailable && onCheckStatus && (
              <button
                type="button"
                className={chatNoticeActionClass}
                ref={checkButtonRef}
                aria-disabled={checking || cancelling || retrying}
                aria-busy={checking}
                onClick={() => void checkStatus()}
              >
                {checking ? "Checking…" : "Check status"}
              </button>
            )}
            {waiting && !statusUnavailable && onRetry && (
              <button
                type="button"
                className={chatNoticeActionClass}
                ref={retryButtonRef}
                disabled={retrying || cancelling || checking}
                onClick={() => {
                  if (!checkingRef.current) onRetry(admission.queueId);
                }}
              >
                {retrying ? "Retrying…" : "Retry request"}
              </button>
            )}
            {waiting && (
              <button
                type="button"
                className={chatNoticeActionClass}
                ref={cancelButtonRef}
                disabled={cancelling || retrying || checking}
                onClick={() => {
                  if (!checkingRef.current) onCancel();
                }}
              >
                {cancelling ? "Cancelling…" : "Cancel"}
              </button>
            )}
          </>
        ) : undefined
      }
    />
  );
}
