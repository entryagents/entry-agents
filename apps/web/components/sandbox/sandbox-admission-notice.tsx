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
  onObserveUncertainStatus,
  retrying = false,
}: {
  admission: WorkspaceAdmission;
  workerStartFailed: boolean;
  statusError: string | null;
  cancelling: boolean;
  cancelError: string | null;
  onCancel: () => void;
  onRetry?: (queueId: string) => void;
  /** Existing cache reconciliation; automatic settlement may sync lifecycle. */
  onCheckStatus?: () => Promise<unknown>;
  /** Independent GET-only observation: must not publish a settlement receipt. */
  onObserveUncertainStatus?: () => Promise<WorkspaceAdmission | null>;
  retrying?: boolean;
}) {
  const waiting = admission.status === "waiting";
  const uncertain = admission.status === "uncertain";
  const statusUnavailable = Boolean(statusError);
  // An explicit uncertain receipt is not progress. Offer the same read-only
  // reconciliation action even when the status GET itself succeeded.
  // Preserve the existing recovery path for a failed SWR receipt. SWR
  // polling pauses while its error is set, so this is an intentional refresh
  // of live state, not the new read-only observation action.
  const observeOnly = uncertain && !statusUnavailable;
  const showCheckStatus = Boolean(
    observeOnly ? onObserveUncertainStatus : statusUnavailable && onCheckStatus,
  );
  const checkingRef = useRef(false);
  const [checking, setChecking] = useState(false);
  const [manualDetail, setManualDetail] = useState<string | null>(null);
  const observationScope = useRef<object | null>(null);
  useLayoutEffect(() => {
    const scope = {};
    observationScope.current = scope;
    setManualDetail(null);
    return () => {
      if (observationScope.current === scope) observationScope.current = null;
    };
  }, [admission.queueId, admission.status, statusUnavailable]);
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
    if (!showCheckStatus || checkingRef.current || cancelling || retrying)
      return;
    checkingRef.current = true;
    setChecking(true);
    const scope = observationScope.current;
    try {
      if (observeOnly && onObserveUncertainStatus) {
        const observed = await onObserveUncertainStatus();
        if (scope && observationScope.current === scope) {
          setManualDetail(
            observed === null
              ? "Last check: no pending request. Workspace unverified."
              : observed.queueId !== admission.queueId ||
                  observed.status !== "uncertain"
                ? "Last check: status changed. Waiting for live update."
                : null,
          );
        }
      } else {
        await onCheckStatus?.();
      }
    } catch {
      if (observeOnly && scope && observationScope.current === scope)
        setManualDetail("Status check failed. No replacement until verified.");
      // The existing status error remains until a verified GET succeeds.
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  };
  const detail = uncertain
    ? (manualDetail ?? "No replacement until verified.")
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
        (waiting && !workerStartFailed && !statusUnavailable && !cancelError) ||
        (uncertain && !statusUnavailable && !cancelError)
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
        waiting || showCheckStatus ? (
          <>
            {showCheckStatus && (
              <button
                type="button"
                className={chatNoticeActionClass}
                ref={checkButtonRef}
                aria-disabled={checking || cancelling || retrying}
                aria-busy={checking}
                onClick={() => void checkStatus()}
              >
                {checking
                  ? "Checking…"
                  : observeOnly
                    ? "Check status"
                    : "Refresh status"}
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
