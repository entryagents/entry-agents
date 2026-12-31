"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import useSWR from "swr";
import {
  cancelWorkspaceAdmission,
  fetchWorkspaceAdmission,
  workspaceAdmissionStatusUrl,
  type QueuedWorkspaceStart,
} from "./sandbox-admission-client";

/** GET-only reconciliation; a disappearing queue never means a VM is ready. */
export function useSandboxAdmission(
  sessionId: string,
  enabled: boolean,
  onSettled?: () => void,
  watchingActiveChat = false,
) {
  const { data, error, mutate } = useSWR(
    enabled ? workspaceAdmissionStatusUrl(sessionId) : null,
    fetchWorkspaceAdmission,
    {
      refreshInterval: (admission) =>
        admission ? 5_000 : watchingActiveChat ? 15_000 : 0,
      revalidateOnFocus: true,
      revalidateOnReconnect: true,
      shouldRetryOnError: false,
    },
  );
  const [workerFailedQueueId, setWorkerFailedQueueId] = useState<string | null>(
    null,
  );
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const previous = useRef<{ sessionId: string; queueId: string } | null>(null);

  useEffect(() => {
    if (data) {
      previous.current = { sessionId, queueId: data.queueId };
    } else if (data === null && previous.current?.sessionId === sessionId) {
      previous.current = null;
      setWorkerFailedQueueId(null);
      onSettled?.();
    }
  }, [data, onSettled, sessionId]);

  const recordQueuedStart = useCallback(
    (queued: QueuedWorkspaceStart) => {
      previous.current = { sessionId, queueId: queued.admission.queueId };
      setCancelError(null);
      setWorkerFailedQueueId(
        queued.workerStartFailed ? queued.admission.queueId : null,
      );
      void mutate(queued.admission, { revalidate: true });
    },
    [mutate, sessionId],
  );

  const cancel = useCallback(async () => {
    if (!data || data.status !== "waiting" || cancelling) return;
    setCancelling(true);
    setCancelError(null);
    try {
      const cancelled = await cancelWorkspaceAdmission(sessionId, data.queueId);
      if (!cancelled)
        setCancelError(
          "This request is no longer waiting. Refreshing its status.",
        );
      await mutate();
    } catch {
      setCancelError("Could not cancel the request. Try again.");
    } finally {
      setCancelling(false);
    }
  }, [cancelling, data, mutate, sessionId]);

  // A manual observation of uncertainty must not publish a null cache
  // receipt: the shared SWR settlement effect may invoke lifecycle sync.
  // Ordinary polling keeps ownership of all queue settlement transitions.
  const handleObserveUncertainStatus = useCallback(async () => {
    if (!enabled || data?.status !== "uncertain")
      throw new Error("Workspace observation no longer available");
    return fetchWorkspaceAdmission(workspaceAdmissionStatusUrl(sessionId));
  }, [enabled, data?.status, sessionId]);

  return {
    admission: data ?? null,
    statusError: error
      ? "Workspace queue status could not be refreshed."
      : null,
    workerStartFailed: Boolean(
      data && data.queueId === workerFailedQueueId && data.status === "waiting",
    ),
    cancelling,
    cancelError,
    recordQueuedStart,
    cancel,
    refresh: mutate,
    handleObserveUncertainStatus,
  };
}
