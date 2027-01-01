"use client";

import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { ChatUiStatus } from "@/lib/chat-streaming-state";
import {
  isChatStoppedByUser,
  markRemoteChatCancellation,
  hasRemoteChatCancellation,
  isChatAutoRecoveryBlocked,
  getChatExplicitActionEpoch,
  hasPendingExplicitChatSend,
} from "@/lib/chat/stop-latch";
import { MAX_DIAGNOSTIC_AGE_MS } from "@/lib/chat/chat-diagnostic-schema";
import { reportChatDiagnostic } from "@/lib/chat/report-chat-diagnostic";
import { StreamDivergenceTracker } from "@/lib/chat/stream-divergence-tracker";
import {
  SUBMITTED_PROBE_GRACE_MS,
  getEffectiveAssistantCheckpointRevision,
  getStreamRecoveryDecision,
  getTerminalSnapshotExpectation,
  type TerminalSnapshotExpectation,
  getStreamRecoveryDelayMs,
  isChatStreamingProbeResponse,
  shouldScheduleStallRecovery,
  shouldAttachErroredServerStream,
  shouldRetryPassiveSnapshot,
  type PassiveSnapshotReceipt,
} from "../stream-recovery-policy";

/**
 * How often a viewer re-probes the run while it believes a turn is in
 * flight. Long enough to be invisible against the API, short enough that
 * a returned user sees their conversation catch up without touching
 * anything. Only controls polling -- never whether we reconnect.
 */
const RECOVERY_POLL_INTERVAL_MS = 2_500;
const ERRORED_COMPLETION_RECONCILE_INTERVAL_MS = 10_000;

type RetryChatStream = (opts?: {
  auto?: boolean;
  strategy?: "hard" | "soft" | "reconnect";
}) => boolean;

type UseStreamRecoveryParams = {
  sessionId: string;
  chatId: string;
  status: ChatUiStatus;
  isChatInFlight: boolean;
  hasAssistantRenderableContent: boolean;
  hasPendingTurn?: boolean;
  retryChatStream: RetryChatStream;
  getLastChunkReceivedAt?: () => number;
  getLastUiChunkReceivedAt?: () => number;
  getActiveWorkflowRunId?: () => string | null;
  hasActiveSendMessages?: () => boolean;
  isStreamOperationActive?: () => boolean;
  onReconcileSnapshot?: (
    expected?: TerminalSnapshotExpectation,
  ) => Promise<boolean> | boolean;
};

export function useStreamRecovery({
  sessionId,
  chatId,
  status,
  isChatInFlight,
  hasAssistantRenderableContent,
  hasPendingTurn = false,
  retryChatStream,
  getLastChunkReceivedAt,
  getLastUiChunkReceivedAt,
  getActiveWorkflowRunId,
  hasActiveSendMessages,
  isStreamOperationActive,
  onReconcileSnapshot,
}: UseStreamRecoveryParams): void {
  const inFlightStartedAtRef = useRef<number | null>(null);
  const divergenceTrackerRef = useRef(new StreamDivergenceTracker());
  const retryChatStreamRef = useRef(retryChatStream);
  retryChatStreamRef.current = retryChatStream;
  const runGetterRef = useRef(getActiveWorkflowRunId);
  runGetterRef.current = getActiveWorkflowRunId;
  const reconcileSnapshotRef = useRef(onReconcileSnapshot);
  reconcileSnapshotRef.current = onReconcileSnapshot;
  const liveStateRef = useRef({
    status,
    isChatInFlight,
    hasAssistantRenderableContent,
    hasPendingTurn,
  });
  liveStateRef.current = {
    status,
    isChatInFlight,
    hasAssistantRenderableContent,
    hasPendingTurn,
  };
  const lastStreamRecoveryAtRef = useRef(0);
  const streamRecoveryProbeInFlightRef = useRef(false);
  const hasAutoRetriedCurrentErrorRef = useRef(false);
  const lastErroredAttachRef = useRef<{
    chatId: string;
    activeStreamId: string | null;
  } | null>(null);
  const lastErroredCompletionRef = useRef<{
    chatId: string;
    stamp: string;
    attemptedAt: number;
  } | null>(null);
  const pendingPassiveSnapshotRef = useRef<PassiveSnapshotReceipt | null>(null);
  const appliedTerminalSnapshotRef = useRef<{
    chatId: string;
    stamp: string;
  } | null>(null);
  const recoveryScopeRef = useRef<{ sessionId: string; chatId: string } | null>(
    null,
  );
  const lastServerStampRef = useRef<{
    chatId: string;
    stamp: string;
    isStreaming: boolean;
    activeStreamId: string | null;
  } | null>(null);

  useLayoutEffect(() => {
    const scope = { sessionId, chatId };
    recoveryScopeRef.current = scope;
    streamRecoveryProbeInFlightRef.current = false;
    pendingPassiveSnapshotRef.current = null;
    appliedTerminalSnapshotRef.current = null;
    lastServerStampRef.current = null;
    lastErroredAttachRef.current = null;
    lastErroredCompletionRef.current = null;
    hasAutoRetriedCurrentErrorRef.current = false;
    lastStreamRecoveryAtRef.current = 0;
    inFlightStartedAtRef.current = liveStateRef.current.isChatInFlight
      ? Date.now()
      : null;
    divergenceTrackerRef.current.reset();
    return () => {
      if (recoveryScopeRef.current === scope) recoveryScopeRef.current = null;
    };
  }, [chatId, sessionId]);

  useEffect(() => {
    if (status !== "error") {
      hasAutoRetriedCurrentErrorRef.current = false;
      lastErroredAttachRef.current = null;
      lastErroredCompletionRef.current = null;
    }
  }, [status, chatId]);

  // Keep the recovery logic in a ref so event-listener effects never
  // churn during streaming. The ref is updated on every render (cheap) while
  // the stable wrapper below keeps a constant identity for effects.
  const maybeRecoverStreamRef = useRef(
    (_opts?: { isVisibilityRecovery?: boolean; isPoll?: boolean }) => {},
  );
  maybeRecoverStreamRef.current = (opts?: {
    isVisibilityRecovery?: boolean;
    isPoll?: boolean;
  }) => {
    const scope = recoveryScopeRef.current;
    if (!scope || scope.sessionId !== sessionId || scope.chatId !== chatId)
      return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return;
    }

    if (isChatStoppedByUser(chatId) || hasPendingExplicitChatSend(chatId)) {
      return;
    }

    const initialLive = liveStateRef.current;
    const now = Date.now();
    const recoveryDecision = getStreamRecoveryDecision({
      now,
      lastRecoveryAt: lastStreamRecoveryAtRef.current,
      status: initialLive.status,
      hasAssistantRenderableContent: initialLive.hasAssistantRenderableContent,
      inFlightStartedAt: inFlightStartedAtRef.current,
      isProbeInFlight: streamRecoveryProbeInFlightRef.current,
      isVisibilityRecovery: Boolean(opts?.isVisibilityRecovery || opts?.isPoll),
      hasActiveSendMessages: hasActiveSendMessages?.() ?? false,
      hasAutoRetriedCurrentError:
        hasAutoRetriedCurrentErrorRef.current ||
        hasRemoteChatCancellation(chatId) ||
        (appliedTerminalSnapshotRef.current !== null &&
          appliedTerminalSnapshotRef.current.chatId === chatId &&
          appliedTerminalSnapshotRef.current.stamp ===
            lastServerStampRef.current?.stamp),
      minIntervalMs: 2_000,
    });

    if (recoveryDecision === "none") {
      return;
    }

    if (recoveryDecision === "retry-error") {
      if (
        hasAutoRetriedCurrentErrorRef.current ||
        isChatAutoRecoveryBlocked(chatId)
      ) {
        return;
      }
      hasAutoRetriedCurrentErrorRef.current = true;
      lastStreamRecoveryAtRef.current = now;
      // A pending local reader or a declined runtime retry is not an
      // accepted attachment. Keep probing until the same owner can attach.
      if (isStreamOperationActive?.()) return;
      const accepted = retryChatStream({ auto: true });
      const lastObserved = lastServerStampRef.current;
      if (
        accepted &&
        lastObserved?.chatId === chatId &&
        lastObserved.isStreaming
      ) {
        lastErroredAttachRef.current = {
          chatId,
          activeStreamId: lastObserved.activeStreamId,
        };
      }
      return;
    }

    lastStreamRecoveryAtRef.current = now;

    streamRecoveryProbeInFlightRef.current = true;
    const observedRun = runGetterRef.current?.() ?? null;
    const observedActionEpoch = getChatExplicitActionEpoch(chatId);
    const probeIsCurrent = () =>
      recoveryScopeRef.current === scope &&
      (runGetterRef.current?.() ?? null) === observedRun &&
      getChatExplicitActionEpoch(chatId) === observedActionEpoch &&
      !hasPendingExplicitChatSend(chatId);

    void (async () => {
      try {
        const response = await fetch(`/api/sessions/${sessionId}/chats`, {
          cache: "no-store",
        });
        if (!response.ok || !probeIsCurrent()) {
          return;
        }

        const payload: unknown = await response.json();
        if (!probeIsCurrent() || !isChatStreamingProbeResponse(payload)) {
          return;
        }

        // Read LIVE client state AFTER the async network round-trip so a mount
        // or send transition that happened while this probe was in flight is
        // never misread through a stale closure.
        const live = liveStateRef.current;
        const operationActive = isStreamOperationActive?.() ?? false;

        const serverChat = payload.chats.find((chat) => chat.id === chatId);
        const withinSubmittedGrace =
          inFlightStartedAtRef.current !== null
            ? Date.now() - inFlightStartedAtRef.current <
              SUBMITTED_PROBE_GRACE_MS
            : Boolean(hasActiveSendMessages?.());
        if (
          isChatStoppedByUser(chatId) ||
          (serverChat?.status === "cancelled" &&
            (hasActiveSendMessages?.() ||
              (live.status === "submitted" && withinSubmittedGrace)))
        )
          return;
        const effectiveCheckpointRevision = serverChat
          ? getEffectiveAssistantCheckpointRevision(serverChat)
          : undefined;
        const serverStamp = serverChat
          ? `${serverChat.isStreaming}:${serverChat.status ?? ""}:${effectiveCheckpointRevision === undefined ? (serverChat.updatedAt ?? "") : (effectiveCheckpointRevision ?? "")}:${serverChat.lastAssistantMessageAt ?? ""}:${serverChat.activeStreamId ?? ""}:${serverChat.lastSettledStreamId ?? ""}`
          : "missing";
        if (appliedTerminalSnapshotRef.current?.stamp !== serverStamp) {
          appliedTerminalSnapshotRef.current = null;
        }
        const previous =
          lastServerStampRef.current?.chatId === chatId
            ? lastServerStampRef.current
            : null;
        lastServerStampRef.current = {
          chatId,
          stamp: serverStamp,
          isStreaming: Boolean(serverChat?.isStreaming),
          activeStreamId: serverChat?.activeStreamId ?? null,
        };

        if (serverChat?.status === "cancelled") {
          divergenceTrackerRef.current.reset();
          if (!markRemoteChatCancellation(chatId)) return;
        }

        if (!serverChat?.isStreaming) {
          divergenceTrackerRef.current.reset();
          const terminalExpectation =
            getTerminalSnapshotExpectation(serverChat);
          // Protect the initial POST /api/chat handshake while status is
          // "submitted" (before activeStreamId is claimed in DB), bounded to
          // SUBMITTED_PROBE_GRACE_MS so a hung POST can never disable recovery
          // forever. Never block once status is "streaming".
          if (live.status === "submitted" && withinSubmittedGrace) {
            return;
          }
          // If the client thinks the chat is in flight, or the server completed/updated
          // a turn while this tab was backgrounded/offline/idle (including before mount),
          // reconcile immediately so the user never has to reload the page to see latest results.
          if (live.isChatInFlight && !isChatAutoRecoveryBlocked(chatId)) {
            retryChatStream({ auto: true, strategy: "soft" });
          } else if (
            live.status === "error" &&
            serverChat?.status === "completed"
          ) {
            // A failed snapshot fetch may leave the SDK in error. Retry
            // terminal reconciliation slowly until it clears, not a full
            // transcript download on every lightweight status poll.
            const previousAttempt = lastErroredCompletionRef.current;
            const attemptedAt = Date.now();
            if (
              !(
                appliedTerminalSnapshotRef.current?.chatId === chatId &&
                appliedTerminalSnapshotRef.current.stamp === serverStamp
              ) &&
              (previousAttempt?.chatId !== chatId ||
                previousAttempt.stamp !== serverStamp ||
                attemptedAt - previousAttempt.attemptedAt >=
                  ERRORED_COMPLETION_RECONCILE_INTERVAL_MS)
            ) {
              lastErroredCompletionRef.current = {
                chatId,
                stamp: serverStamp,
                attemptedAt,
              };
              const applied =
                await reconcileSnapshotRef.current?.(terminalExpectation);
              if (applied && probeIsCurrent()) {
                appliedTerminalSnapshotRef.current = {
                  chatId,
                  stamp: serverStamp,
                };
                if (
                  pendingPassiveSnapshotRef.current?.chatId === chatId &&
                  pendingPassiveSnapshotRef.current.stamp === serverStamp
                ) {
                  pendingPassiveSnapshotRef.current = null;
                }
              }
            }
          } else {
            const terminal = Boolean(terminalExpectation);
            const changed =
              (previous !== null && previous.stamp !== serverStamp) ||
              // A cached SSR assistant tail may look complete while the
              // initial detail fetch failed. The first terminal list
              // observation is not proof that its transcript was applied.
              (previous === null && (live.hasPendingTurn || terminal));
            const attemptedAt = Date.now();
            const pending = pendingPassiveSnapshotRef.current;
            const retryPending =
              terminal &&
              shouldRetryPassiveSnapshot({
                pending,
                chatId,
                stamp: serverStamp,
                now: attemptedAt,
              });
            if ((changed || retryPending) && reconcileSnapshotRef.current) {
              const receipt = terminal
                ? { chatId, stamp: serverStamp, attemptedAt }
                : null;
              pendingPassiveSnapshotRef.current = receipt;
              // A refused snapshot merge, network failure, or non-OK response
              // must not consume the checkpoint observation. Retry only on the
              // existing throttled status poll, not every UI render.
              const applied =
                await reconcileSnapshotRef.current(terminalExpectation);
              if (
                applied &&
                probeIsCurrent() &&
                pendingPassiveSnapshotRef.current === receipt
              ) {
                pendingPassiveSnapshotRef.current = null;
                if (terminal)
                  appliedTerminalSnapshotRef.current = {
                    chatId,
                    stamp: serverStamp,
                  };
              }
            } else if (!terminal) {
              pendingPassiveSnapshotRef.current = null;
            }
          }
          return;
        }
        pendingPassiveSnapshotRef.current = null;
        appliedTerminalSnapshotRef.current = null;
        // A later active run may belong to another device. Without an
        // exact run-bound attach, keep this viewer read-only after remote
        // cancellation; terminal snapshots are still reconciled above.
        if (isChatAutoRecoveryBlocked(chatId)) return;

        // An errored viewer has no healthy live reader to diagnose. Continue
        // passive observation, attaching only for a newly observed active
        // owner and never once per checkpoint or while another attach is active.
        if (live.status === "error") {
          const lastAttach = lastErroredAttachRef.current;
          if (
            shouldAttachErroredServerStream({
              operationActive,
              previouslyAttached: lastAttach?.chatId === chatId,
              previousAttachedStreamId:
                lastAttach?.chatId === chatId
                  ? lastAttach.activeStreamId
                  : null,
              serverActiveStreamId: serverChat.activeStreamId ?? null,
            }) &&
            !isChatStoppedByUser(chatId)
          ) {
            hasAutoRetriedCurrentErrorRef.current = true;
            if (retryChatStream({ auto: true, strategy: "soft" })) {
              lastErroredAttachRef.current = {
                chatId,
                activeStreamId: serverChat.activeStreamId ?? null,
              };
            }
          }
          return;
        }

        // Attach when this device is not yet streaming and no single-flight
        // mount resume / send operation is already connecting.
        if (
          !live.isChatInFlight &&
          !operationActive &&
          !isChatStoppedByUser(chatId)
        ) {
          hasAutoRetriedCurrentErrorRef.current = false;
          retryChatStream({ auto: true, strategy: "soft" });
          return;
        }

        // Protect the initial POST /api/chat handshake while status is still
        // "submitted" (before HTTP 200 SSE headers arrive), so we never abort a
        // freshly submitted request before it receives `x-workflow-run-id`.
        const nowAfterProbe = Date.now();
        const withinSubmittedGraceForLive =
          inFlightStartedAtRef.current !== null
            ? nowAfterProbe - inFlightStartedAtRef.current <
              SUBMITTED_PROBE_GRACE_MS
            : Boolean(hasActiveSendMessages?.());
        if (live.status === "submitted" && withinSubmittedGraceForLive) {
          return;
        }

        // Detect ALL three silent live-stream stalls cleanly without false positives:
        // 1. Run handoff mismatch (`serverChat.activeStreamId !== clientActiveWorkflowRunId`)
        // 2. Server-ahead-of-stream: durable checkpoint revision keeps advancing
        //    (legacy pinned runs use Postgres updatedAt) while parsed UI chunks (`lastUiChunkAt`)
        //    stay frozen (even if 10s `: keepalive\n\n` bytes keep arriving!).
        // 3. Dead TCP socket: even 10s SSE keepalives stop arriving (>25s foreground,
        //    >5s after tab visibility return).
        const clientActiveWorkflowRunId = runGetterRef.current?.() ?? null;
        const clientLastUiChunkAt = getLastUiChunkReceivedAt?.() ?? 0;
        const clientLastTransportByteAt = getLastChunkReceivedAt?.() ?? 0;
        const divergence = divergenceTrackerRef.current.evaluate({
          now: nowAfterProbe,
          serverUpdatedAt: serverChat.updatedAt,
          serverAssistantCheckpointRevision: effectiveCheckpointRevision,
          serverActiveStreamId: serverChat.activeStreamId,
          clientActiveWorkflowRunId,
          clientLastUiChunkAt,
          clientLastTransportByteAt,
          inFlightStartedAt: inFlightStartedAtRef.current,
          isVisibilityRecovery: Boolean(opts?.isVisibilityRecovery),
        });

        const serverAdvancedWhileHidden =
          Boolean(opts?.isVisibilityRecovery) &&
          previous !== null &&
          previous.stamp !== serverStamp;

        if (divergence.kind === "reconnect") {
          inFlightStartedAtRef.current = nowAfterProbe;
          reportChatDiagnostic({
            sessionId,
            chatId,
            eventType: "stream-divergence",
            workflowRunId:
              serverChat.activeStreamId ?? clientActiveWorkflowRunId,
            details: {
              reason: divergence.reason,
              serverUpdatedAt: serverChat.updatedAt,
              progressSignal:
                effectiveCheckpointRevision === undefined
                  ? "legacy-timestamp"
                  : "checkpoint-revision",
              serverAssistantCheckpointRevision: effectiveCheckpointRevision,
              clientRunId: clientActiveWorkflowRunId,
              serverRunId: serverChat.activeStreamId ?? null,
              lastChunkAgeMs:
                clientLastTransportByteAt > 0
                  ? Math.min(
                      MAX_DIAGNOSTIC_AGE_MS,
                      Math.max(0, nowAfterProbe - clientLastTransportByteAt),
                    )
                  : null,
              lastUiChunkAgeMs:
                clientLastUiChunkAt > 0
                  ? Math.min(
                      MAX_DIAGNOSTIC_AGE_MS,
                      Math.max(0, nowAfterProbe - clientLastUiChunkAt),
                    )
                  : null,
              isVisibilityRecovery: Boolean(opts?.isVisibilityRecovery),
            },
          });
          // retryChatStream performs its own snapshot fetch/merge (reconnect
          // strategy); firing onReconcileSnapshot in parallel can interleave
          // with its stream stop/replace. Let reconnect own the reconcile.
          retryChatStream({ auto: true, strategy: "reconnect" });
        } else if (serverAdvancedWhileHidden) {
          // Catch up through the serialized reader replacement, not a direct
          // setMessages while the AI SDK's activeResponse is still consuming
          // buffered frames and can overwrite the server checkpoint.
          if (operationActive || live.isChatInFlight) {
            retryChatStream({ auto: true, strategy: "reconnect" });
          } else {
            await reconcileSnapshotRef.current?.();
          }
        }
      } catch {
        // Ignore transient probe failures and try again on next interval.
      } finally {
        if (recoveryScopeRef.current === scope)
          streamRecoveryProbeInFlightRef.current = false;
      }
    })();
  };

  // Stable identity wrappers – safe to use in effect dependency arrays without
  // causing teardown/re-register cycles.
  const maybeRecoverStream = useCallback(() => {
    maybeRecoverStreamRef.current();
  }, []);

  const maybeRecoverStreamOnVisibility = useCallback(() => {
    maybeRecoverStreamRef.current({ isVisibilityRecovery: true });
  }, []);

  const maybeRecoverStreamOnPoll = useCallback(() => {
    maybeRecoverStreamRef.current({ isPoll: true });
  }, []);

  useEffect(() => {
    if (isChatInFlight) {
      if (inFlightStartedAtRef.current === null) {
        inFlightStartedAtRef.current = Date.now();
      }
      return;
    }

    inFlightStartedAtRef.current = null;
    divergenceTrackerRef.current.reset();
  }, [isChatInFlight, chatId, sessionId]);

  // Recover from transient connection drops when the tab regains visibility
  // or the network comes back. If the tab was backgrounded for >= 30s (or
  // restored from bfcache), force an immediate reconnect/reconcile so Chrome's
  // buffered SSE chunks can never keep the UI stuck on stale progress.
  useEffect(() => {
    const LONG_BACKGROUND_THRESHOLD_MS = 10_000;
    let hiddenAt: number | null =
      document.visibilityState === "hidden" ? Date.now() : null;

    const triggerLongBackgroundRecovery = () => {
      // Reset the baseline tracker: the panel is being forcibly reconnected
      // and the stale baseline must not trigger a second divergence reconnect.
      divergenceTrackerRef.current.reset();
      lastStreamRecoveryAtRef.current = 0;
      hasAutoRetriedCurrentErrorRef.current = false;
      if (
        liveStateRef.current.isChatInFlight &&
        !isChatAutoRecoveryBlocked(chatId)
      ) {
        // retryChatStream (reconnect strategy) performs its own snapshot
        // fetch/merge, so do not fire onReconcileSnapshot in parallel.
        retryChatStreamRef.current({ auto: true, strategy: "reconnect" });
        // Record the recovery so the focus/visibility probe that usually
        // follows a tab return does not reconnect a second time.
        lastStreamRecoveryAtRef.current = Date.now();
      } else {
        maybeRecoverStreamOnVisibility();
      }
    };

    const onVisible = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        return;
      }
      if (document.visibilityState === "visible") {
        const hiddenDurationMs = hiddenAt !== null ? Date.now() - hiddenAt : 0;
        hiddenAt = null;
        if (hiddenDurationMs >= LONG_BACKGROUND_THRESHOLD_MS) {
          triggerLongBackgroundRecovery();
          return;
        }
        // Never let a background poll throttle swallow a real tab-return check.
        lastStreamRecoveryAtRef.current = 0;
        maybeRecoverStreamOnVisibility();
      }
    };

    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        triggerLongBackgroundRecovery();
      }
    };

    const onFocus = () => {
      maybeRecoverStreamOnVisibility();
    };

    const onOnline = () => {
      // Reset throttle and error auto-retry latch so online recovery runs immediately.
      lastStreamRecoveryAtRef.current = 0;
      hasAutoRetriedCurrentErrorRef.current = false;
      maybeRecoverStreamOnVisibility();
    };

    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);

    // Poll every 2.5s across all open devices so any device viewing the same
    // chat attaches to a newly started stream in real time and reconciles
    // immediately when a stream completes. The mount probe is NOT a visibility
    // recovery (no hidden period yet), so the first checkpoint never counts as
    // an unseen advance; the baseline is recorded by the first poll.
    maybeRecoverStream();
    const recoveryPoll = window.setInterval(() => {
      if (
        typeof document === "undefined" ||
        document.visibilityState === "visible"
      ) {
        maybeRecoverStreamOnPoll();
      }
    }, RECOVERY_POLL_INTERVAL_MS);

    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
      window.clearInterval(recoveryPoll);
    };
  }, [
    chatId,
    sessionId,
    maybeRecoverStream,
    maybeRecoverStreamOnPoll,
    maybeRecoverStreamOnVisibility,
  ]);

  useEffect(() => {
    const isDocumentVisible =
      typeof document === "undefined" || document.visibilityState === "visible";

    if (
      !shouldScheduleStallRecovery({
        isChatInFlight,
        hasAssistantRenderableContent,
        isDocumentVisible,
      })
    ) {
      return;
    }

    const waitMs = getStreamRecoveryDelayMs({
      now: Date.now(),
      inFlightStartedAt: inFlightStartedAtRef.current,
    });
    const timeout = setTimeout(() => {
      maybeRecoverStream();
    }, waitMs);

    return () => clearTimeout(timeout);
  }, [isChatInFlight, hasAssistantRenderableContent, maybeRecoverStream]);
}
