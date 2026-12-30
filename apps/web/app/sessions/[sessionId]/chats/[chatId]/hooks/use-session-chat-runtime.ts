"use client";

import { type UseChatHelpers, useChat } from "@ai-sdk/react";
import { isToolUIPart } from "ai";
import { toast } from "sonner";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  WebAgentUIMessage,
  WebAgentWorkspaceStatusData,
} from "@/app/types";
import { AbortableChatTransport } from "@/lib/abortable-chat-transport";
import { triggerBillingSync } from "@/components/sidebar-billing-widget";
import { mergePreservingLocalWork } from "@/lib/chat/merge-preserving-local-work";
import { SingleFlightStreamController } from "@/lib/chat/single-flight-stream-controller";
import { dedupeMessageList } from "@/lib/chat/dedupe-message-reasoning";
import {
  abortChatInstanceTransport,
  getOrCreateChatInstance,
} from "@/lib/chat-instance-manager";
import { cleanupChatRouteOnUnmount } from "@/lib/chat-route-cleanup";
import { isFriendlyChatErrorText } from "@/lib/chat/friendly-error";
import {
  clearChatStoppedByUser,
  isChatStoppedByUser,
  markChatStoppedByUser,
} from "@/lib/chat/stop-latch";
import { getTeamRoleModelsSnapshot } from "@/lib/team/role-models-store";
import {
  CONTINUE_AFTER_ERROR_PROMPT,
  getDeadTurnRetryAction,
} from "@/app/sessions/[sessionId]/chats/[chatId]/stream-recovery-policy";
import {
  clearChatWorkspaceStatus,
  getChatWorkspaceStatusSnapshot,
  setChatWorkspaceStatus,
  subscribeChatWorkspaceStatus,
} from "@/lib/workspace-status-store";

// Keep stream updates close to the browser paint rate. The previous 75 ms
// throttle made reasoning text visibly lag behind the Gateway SSE stream.
const CHAT_UI_UPDATE_THROTTLE_MS = 33;

export type RetryChatStreamOptions = {
  auto?: boolean;
  strategy?: "hard" | "soft" | "reconnect";
};

type UseSessionChatRuntimeParams = {
  sessionId: string;
  chatId: string;
  initialMessages: WebAgentUIMessage[];
  initialChatActiveStreamId: string | null | undefined;
  initialChatStatus?: string | null;
  contextLimit: number | null;
};

type UseSessionChatRuntimeReturn = {
  chat: UseChatHelpers<WebAgentUIMessage>;
  stopChatStream: () => Promise<boolean>;
  stopLocalChatStream: () => Promise<void>;
  retryChatStream: (opts?: RetryChatStreamOptions) => boolean;
  getLastChunkReceivedAt: () => number;
  getLastUiChunkReceivedAt: () => number;
  getActiveWorkflowRunId: () => string | null;
  hasActiveSendMessages: () => boolean;
  isStreamOperationActive: () => boolean;
  isReconnecting: boolean;
  workspaceStatus: WebAgentWorkspaceStatusData | null;
  clearWorkspaceStatus: () => void;
};

/**
 * Custom predicate for auto-submitting messages from the client browser.
 *
 * Server-side tools (`bash`, `read`, `write`, `edit`, `task`, etc.) are executed
 * durably across steps inside `runAgentWorkflow` on the server without any client
 * involvement. The client must ONLY auto-submit a new `/api/chat` turn when a
 * human-in-the-loop interaction completed in the browser:
 *   1. A tool approval gate (`part.state === "approval-responded"`), or
 *   2. The client-only `ask_user_question` tool (`part.type === "tool-ask_user_question"`
 *      transitioning to `output-available`).
 *
 * Returning `true` for ordinary server-executed tools (`output-available` /
 * `output-error`) would cause a reconnecting or stream-interrupted browser tab
 * to fire a duplicate `POST /api/chat` while the server workflow is already
 * continuing or has finished.
 */
export function shouldAutoSubmit({
  messages,
}: {
  messages: WebAgentUIMessage[];
}): boolean {
  const lastMessage = messages[messages.length - 1];
  if (!lastMessage || lastMessage.role !== "assistant") return false;

  // Find the last step-start to get tools from the current step only
  const lastStepStartIndex = lastMessage.parts.reduce(
    (lastIndex, part, index) =>
      part.type === "step-start" ? index : lastIndex,
    -1,
  );

  // Get tool invocations from the last step (non-provider-executed)
  const lastStepToolInvocations = lastMessage.parts
    .slice(lastStepStartIndex + 1)
    .filter(isToolUIPart)
    .filter((part) => !part.providerExecuted);

  // If no tool invocations, don't auto-submit
  if (lastStepToolInvocations.length === 0) return false;

  // Require at least one client-responded tool interaction in the last step
  const hasClientToolResponse = lastStepToolInvocations.some(
    (part) =>
      part.state === "approval-responded" ||
      (part.type === "tool-ask_user_question" &&
        part.state === "output-available"),
  );
  if (!hasClientToolResponse) return false;

  // Auto-submit only if ALL tools in the step are in a terminal state
  // (none still waiting in input-available / approval-requested / input-streaming)
  return lastStepToolInvocations.every(
    (part) =>
      part.state === "output-available" ||
      part.state === "output-error" ||
      part.state === "approval-responded",
  );
}

export function useSessionChatRuntime({
  sessionId,
  chatId,
  initialMessages,
  initialChatActiveStreamId,
  initialChatStatus,
  contextLimit,
}: UseSessionChatRuntimeParams): UseSessionChatRuntimeReturn {
  const routeActiveRef = useRef(false);
  useEffect(() => {
    routeActiveRef.current = true;
    return () => {
      routeActiveRef.current = false;
    };
  }, [chatId]);
  const stopEpochRef = useRef(0);
  const contextLimitRef = useRef<number | null>(contextLimit);
  const userStoppedRef = useRef(
    initialChatStatus === "cancelled" || isChatStoppedByUser(chatId),
  );
  const workspaceStatus = useSyncExternalStore(
    useCallback(
      (listener) => subscribeChatWorkspaceStatus(chatId, listener),
      [chatId],
    ),
    useCallback(() => getChatWorkspaceStatusSnapshot(chatId), [chatId]),
    () => null,
  );

  useEffect(() => {
    contextLimitRef.current = contextLimit;
  }, [contextLimit]);

  const [isReconnecting, setIsReconnecting] = useState(false);
  const reconnectingStartedAtRef = useRef(0);
  const markReconnecting = useCallback((next: boolean) => {
    if (next) {
      reconnectingStartedAtRef.current = Date.now();
    }
    setIsReconnecting(next);
  }, []);
  const forceReconcileOnFinishRef = useRef(false);
  const settledSnapshotOnFinishRef = useRef<WebAgentUIMessage[] | null>(null);
  const pendingSegmentHandoffRef = useRef(false);
  // Run id advertised by data-segment-handoff. Applied only when the new
  // segment actually starts (see onFinish), so the divergence probe never
  // compares a not-yet-committed client id against the old server id.
  const pendingNextRunIdRef = useRef<string | null>(null);
  // The transport that actually owns the live stream (set below, after it is
  // resolved). Callbacks must mutate THIS one, not the memoized transport,
  // which may be orphaned when an existing chat instance was reused.
  const activeTransportRef = useRef<AbortableChatTransport | null>(null);
  const streamController = useMemo(
    () => new SingleFlightStreamController(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one serialized controller per chatId
    [chatId],
  );
  const streamControllerRef = useRef(streamController);
  streamControllerRef.current = streamController;

  const transport = useMemo(
    () =>
      new AbortableChatTransport<WebAgentUIMessage>({
        api: "/api/chat",
        body: () => {
          const requestContextLimit = contextLimitRef.current;
          const teamRoleModels = getTeamRoleModelsSnapshot(chatId);
          return {
            sessionId,
            chatId,
            ...(Object.keys(teamRoleModels).length > 0
              ? { teamRoleModels }
              : {}),
            ...(requestContextLimit !== null
              ? {
                  context: {
                    contextLimit: requestContextLimit,
                  },
                }
              : {}),
          };
        },
        onReconnectNeeded: () => {
          forceReconcileOnFinishRef.current = true;
          setIsReconnecting(true);
        },
        onCompletedSnapshotNeeded: (settledMessages) => {
          if (settledMessages) {
            settledSnapshotOnFinishRef.current = settledMessages;
          } else {
            forceReconcileOnFinishRef.current = true;
          }
        },
        // Always start from chunk 0 so the stream's `start` (messageId) and
        // `*-start` chunks are received on every reload and secondary device,
        // preventing @workflow/ai's orphanFilter from dropping live deltas.
        initialStartIndex: 0,
        prepareReconnectToStreamRequest: ({ id }) => ({
          api: `/api/chat/${id}/stream`,
        }),
      }),
    [sessionId, chatId],
  );

  const {
    instance: chatInstance,
    transport: managedTransport,
    alreadyExisted,
  } = useMemo(
    () =>
      getOrCreateChatInstance(chatId, {
        id: chatId,
        transport,
        messages: initialMessages,
        onData: (dataPart) => {
          setIsReconnecting(false);
          if (dataPart.type === "data-workspace-status") {
            setChatWorkspaceStatus(chatId, dataPart.data);
          } else if (
            (dataPart as { type?: string }).type === "data-segment-handoff"
          ) {
            pendingSegmentHandoffRef.current = true;
            const nextRunId = (dataPart as { data?: { nextRunId?: unknown } })
              .data?.nextRunId;
            if (typeof nextRunId === "string" && nextRunId.length > 0) {
              pendingNextRunIdRef.current = nextRunId;
            }
          }
          triggerBillingSync();
        },
        onFinish: ({ isAbort }) => {
          const activeController = streamController;
          if (
            streamControllerRef.current !== activeController ||
            !routeActiveRef.current
          )
            return;
          const generation = activeController.getGeneration();
          if (isAbort || activeController.isSuppressedGeneration(generation)) {
            // Abandoned/suppressed handoff: drop the refs so a later normal
            // finish is never misread as a pending handoff.
            pendingSegmentHandoffRef.current = false;
            pendingNextRunIdRef.current = null;
            settledSnapshotOnFinishRef.current = null;
            return;
          }
          const settledSnapshot = settledSnapshotOnFinishRef.current;
          settledSnapshotOnFinishRef.current = null;
          if (settledSnapshot) {
            // The SDK has finished applying the old reader. Merge its committed
            // checkpoint synchronously before recovery attaches a successor,
            // rather than letting an async GET race a new activeResponse.
            pendingSegmentHandoffRef.current = false;
            pendingNextRunIdRef.current = null;
            forceReconcileOnFinishRef.current = false;
            chat.setMessages(
              mergePreservingLocalWork(settledSnapshot, chatInstance.messages),
            );
            setIsReconnecting(false);
            triggerBillingSync();
            return;
          }
          if (
            pendingSegmentHandoffRef.current &&
            !userStoppedRef.current &&
            !isChatStoppedByUser(chatId)
          ) {
            pendingSegmentHandoffRef.current = false;
            setIsReconnecting(true);
            const ownerTransport = activeTransportRef.current ?? transport;
            const previousRunId = ownerTransport.getActiveWorkflowRunId();
            const nextRunId = pendingNextRunIdRef.current;
            pendingNextRunIdRef.current = null;
            const mayResume = () =>
              routeActiveRef.current &&
              streamControllerRef.current === activeController &&
              !userStoppedRef.current &&
              !isChatStoppedByUser(chatId) &&
              ownerTransport === (activeTransportRef.current ?? transport) &&
              ownerTransport.getActiveWorkflowRunId() === previousRunId;
            // SDK onFinish runs before its makeRequest promise settles.
            // Reserve the successor only once the old generation exits.
            void activeController
              .afterGenerationSettles(generation, async () => {
                if (!mayResume()) return;
                await activeController.runExclusive({
                  kind: "resume",
                  execute: async () => {
                    if (!mayResume()) return;
                    if (nextRunId) {
                      ownerTransport.setActiveWorkflowRunId(nextRunId);
                    }
                    await chatRef.current.resumeStream();
                  },
                });
              })
              .catch(() => {
                if (
                  routeActiveRef.current &&
                  streamControllerRef.current === activeController
                ) {
                  setIsReconnecting(false);
                }
              });
            return;
          }
          pendingSegmentHandoffRef.current = false;
          pendingNextRunIdRef.current = null;
          setIsReconnecting(false);
          triggerBillingSync();
          const shouldReconcileAfterDrop = forceReconcileOnFinishRef.current;
          forceReconcileOnFinishRef.current = false;
          const dedupedLocal = dedupeMessageList(chatInstance.messages);
          if (
            dedupedLocal.length !== chatInstance.messages.length ||
            dedupedLocal.some((m, i) => m !== chatInstance.messages[i])
          ) {
            chat.setMessages(dedupedLocal);
          }
          const lastMsg = dedupedLocal[dedupedLocal.length - 1];
          const hasNonErrorReply =
            lastMsg?.role === "assistant" &&
            lastMsg.parts.some(
              (p) =>
                (p.type === "text" &&
                  p.text.trim().length > 0 &&
                  !isFriendlyChatErrorText(p.text)) ||
                p.type.startsWith("tool-") ||
                p.type === "reasoning",
            );
          if (hasNonErrorReply) {
            chat.clearError();
          }
          if (!hasNonErrorReply || shouldReconcileAfterDrop) {
            void fetch(`/api/sessions/${sessionId}/chats/${chatId}`, {
              cache: "no-store",
            })
              .then(async (res) => {
                if (!res.ok) return;
                const data = (await res.json()) as {
                  messages?: WebAgentUIMessage[];
                };
                if (Array.isArray(data.messages) && data.messages.length > 0) {
                  chat.setMessages(
                    mergePreservingLocalWork(
                      data.messages,
                      chatInstance.messages,
                    ),
                  );
                }
              })
              .catch(() => {});
          }
        },
        onError: () => {
          setIsReconnecting(false);
          triggerBillingSync();
        },
        sendAutomaticallyWhen: ({ messages }) => {
          if (userStoppedRef.current || isChatStoppedByUser(chatId)) {
            return false;
          }
          return shouldAutoSubmit({ messages });
        },
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only create once per chatId; init values are only used at creation time
    [chatId],
  );

  // Track explicit user-initiated stops so auto-recovery doesn't immediately
  // reconnect to the still-running server stream (the main cause of the
  // "need to tap stop 3 times on iOS" bug).
  const retryInFlightRef = useRef(false);
  const retryGenerationRef = useRef(0);

  const stopChatStream = useCallback((): Promise<boolean> => {
    stopEpochRef.current += 1;
    userStoppedRef.current = true;
    markChatStoppedByUser(chatId);

    // Send the current assistant message snapshot so the server can persist
    // mid-step output before cancelling the workflow.
    const lastMessage = chatInstance.messages[chatInstance.messages.length - 1];
    const assistantMessage =
      lastMessage?.role === "assistant" ? lastMessage : undefined;
    const expectedWorkflowRunId =
      activeTransportRef.current?.getActiveWorkflowRunId() ??
      (activeTransportRef.current?.hasActiveSendMessages()
        ? null
        : (initialChatActiveStreamId ?? null));
    const stopBody = JSON.stringify({
      expectedWorkflowRunId,
      ...(assistantMessage ? { assistantMessage } : {}),
    });

    // Fire the server stop immediately while keeping UI abort instant.
    // Browsers reject keepalive payloads larger than ~64 KiB, so only enable
    // keepalive when the serialized snapshot fits safely under that cap.
    const stopRequestPromise = fetch(`/api/chat/${chatId}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: stopBody,
      keepalive: stopBody.length <= 60_000,
    })
      .then((response) => {
        if (!response.ok) {
          toast.error("Failed to stop active workflow");
          return false;
        }
        return true;
      })
      .catch(() => {
        toast.error("Failed to reach server to stop workflow");
        return false;
      })
      .finally(() => {
        triggerBillingSync();
      });

    void chatInstance.stop();
    abortChatInstanceTransport(chatId);
    triggerBillingSync();
    return stopRequestPromise;
  }, [chatId, chatInstance, initialChatActiveStreamId]);

  // Compute resume only once on mount. If this tracks `chatInstance.status`
  // reactively, transient ready/submitted transitions during tool loops can
  // retrigger `resumeStream()` and replay recent chunks on top of the live
  // stream, causing visible jank.
  const shouldResumeOnMountRef = useRef(
    !!initialChatActiveStreamId &&
      initialChatStatus !== "cancelled" &&
      !isChatStoppedByUser(chatId) &&
      (!alreadyExisted ||
        chatInstance.status === "ready" ||
        chatInstance.status === "error"),
  );

  // Never pass `resume: true` to `useChat`: @ai-sdk/react fires an untracked,
  // unlocked `resumeStream()` on mount that races with `useStreamRecovery` and
  // our reactive resume effect, creating two concurrent `makeRequest()`
  // coroutines that ping-pong `chat.messages`. Instead, ALL stream resume and
  // send operations are serialized through `SingleFlightStreamController`.
  const chat = useChat<WebAgentUIMessage>({
    chat: chatInstance,
    resume: false,
    experimental_throttle: CHAT_UI_UPDATE_THROTTLE_MS,
  });

  const chatRef = useRef(chat);
  chatRef.current = chat;

  const stopLocalChatStream = useCallback(async () => {
    // Abort the underlying SSE transport FIRST so a stalled reader (e.g. from
    // `reconnectToStream`, which uses its own `readController`) unblocks
    // immediately instead of hanging `await chatInstance.stop()` indefinitely.
    abortChatInstanceTransport(chatId);
    try {
      await Promise.race([
        chatInstance.stop(),
        new Promise<void>((resolve) => setTimeout(resolve, 500)),
      ]);
    } catch {
      // Ignore local stop failures when reconciling/replacing a stream.
    }
  }, [chatId, chatInstance]);

  const serializedSendMessage = useCallback<
    UseChatHelpers<WebAgentUIMessage>["sendMessage"]
  >(
    async (message, options) => {
      const stopEpoch = stopEpochRef.current;
      const controller = streamControllerRef.current;
      const outcome = await controller.runExclusive({
        kind: "send",
        forceReplace: true,
        abortPrevious: stopLocalChatStream,
        execute: async () => {
          if (
            stopEpochRef.current !== stopEpoch ||
            !routeActiveRef.current ||
            streamControllerRef.current !== controller
          ) {
            throw new Error("Message not sent because the stream was stopped");
          }
          await chatRef.current.sendMessage(message, options);
        },
      });
      if (!outcome.ran)
        throw new Error("Another stream operation is still settling");
    },
    [stopLocalChatStream],
  );

  const serializedRegenerate = useCallback<
    UseChatHelpers<WebAgentUIMessage>["regenerate"]
  >(
    async (options) => {
      const stopEpoch = stopEpochRef.current;
      const controller = streamControllerRef.current;
      const outcome = await controller.runExclusive({
        kind: "send",
        forceReplace: true,
        abortPrevious: stopLocalChatStream,
        execute: async () => {
          if (
            stopEpochRef.current !== stopEpoch ||
            !routeActiveRef.current ||
            streamControllerRef.current !== controller
          ) {
            throw new Error("Retry not started because the stream was stopped");
          }
          await chatRef.current.regenerate(options);
        },
      });
      if (!outcome.ran)
        throw new Error("Another stream operation is still settling");
    },
    [stopLocalChatStream],
  );

  const serializedResumeStream = useCallback<
    UseChatHelpers<WebAgentUIMessage>["resumeStream"]
  >(
    async (options) => {
      await streamControllerRef.current.runExclusive({
        kind: "resume",
        forceReplace: false,
        execute: async () => {
          if (
            !routeActiveRef.current ||
            userStoppedRef.current ||
            isChatStoppedByUser(chatId)
          )
            return;
          await chatRef.current.resumeStream(options);
        },
      });
    },
    [chatId],
  );

  const serializedAddToolApprovalResponse = useCallback<
    UseChatHelpers<WebAgentUIMessage>["addToolApprovalResponse"]
  >(
    async (options) => {
      // Explicit user Allow/Deny must always clear any prior stop-latch so
      // `sendAutomaticallyWhen` is never blocked from resuming the agent.
      userStoppedRef.current = false;
      clearChatStoppedByUser(chatId);
      await chatRef.current.addToolApprovalResponse(options);
    },
    [chatId],
  );

  const serializedAddToolOutput = useCallback<
    UseChatHelpers<WebAgentUIMessage>["addToolOutput"]
  >(
    async (options) => {
      // Answering ask_user_question must clear any prior stop-latch and
      // guarantee the workflow resumes even if sendAutomaticallyWhen did not
      // fire (for example when a trailing step-start exists or status was ready).
      userStoppedRef.current = false;
      clearChatStoppedByUser(chatId);
      await chatRef.current.addToolOutput(options);
      if (options.tool === "ask_user_question") {
        await Promise.resolve();
        if (chatRef.current.status === "ready") {
          await serializedSendMessage();
        }
      }
    },
    [chatId, serializedSendMessage],
  );

  const wrappedChat = useMemo<UseChatHelpers<WebAgentUIMessage>>(
    () => ({
      ...chat,
      sendMessage: serializedSendMessage,
      regenerate: serializedRegenerate,
      resumeStream: serializedResumeStream,
      addToolApprovalResponse: serializedAddToolApprovalResponse,
      addToolOutput: serializedAddToolOutput,
    }),
    [
      chat,
      serializedAddToolApprovalResponse,
      serializedAddToolOutput,
      serializedRegenerate,
      serializedResumeStream,
      serializedSendMessage,
    ],
  );

  // Clear "Reconnecting to live stream" as soon as the SSE stream attaches
  // (`chat.status === "streaming"`), finishes (`ready`/`error`), or after a 5s
  // safety timeout so it never stays stuck during long-running tool calls.
  useEffect(() => {
    if (!isReconnecting) return;
    if (
      chat.status === "ready" ||
      chat.status === "error" ||
      chat.status === "streaming"
    ) {
      markReconnecting(false);
      return;
    }
    const timer = window.setTimeout(() => {
      markReconnecting(false);
    }, 5_000);
    return () => window.clearTimeout(timer);
  }, [isReconnecting, chat.status, markReconnecting]);

  /**
   * Clear a transient chat error (e.g. iOS "Load failed") and attempt to
   * resume the server-side stream if one is still active.
   *
   * When called from a manual "Retry" button we always want to reconnect, so
   * the stopped flag is reset.  When called from the automatic
   * visibility-change / online recovery handler, the flag is checked first so
   * that a user-initiated stop is respected and the stream is not silently
   * restarted.
   */
  const retryChatStream = useCallback(
    (opts?: RetryChatStreamOptions) => {
      const strategy = opts?.strategy ?? (opts?.auto ? "soft" : "hard");
      // If the user explicitly stopped the stream, don't auto-reconnect.
      // This prevents the "tap stop 3 times" loop on iOS where aborting the
      // transport causes a transient error that the auto-recovery immediately
      // reconnects.
      if (
        opts?.auto &&
        (userStoppedRef.current || isChatStoppedByUser(chatId))
      ) {
        // Still clear the error so the UI doesn't show a stale error banner.
        chatRef.current.clearError();
        return false;
      }
      if (
        opts?.auto &&
        typeof navigator !== "undefined" &&
        navigator.onLine === false
      ) {
        return false;
      }
      if (retryInFlightRef.current && strategy === "soft") {
        return false;
      }
      if (!opts?.auto) {
        userStoppedRef.current = false;
        clearChatStoppedByUser(chatId);
      }
      retryInFlightRef.current = true;
      const retryGeneration = ++retryGenerationRef.current;

      void (async () => {
        try {
          if (strategy === "hard") {
            // Manual retry: clear the error IMMEDIATELY for snappy feedback.
            chatRef.current.clearError();
          }

          // Check authoritative server state FIRST before assuming a live
          // stream exists. If the workflow already completed while the client
          // was offline/away, reconcile silently without flashing
          // "Reconnecting to live stream".
          let serverKnownStreaming: boolean | null = null;
          let serverSnapshotData: {
            status?: string;
            messages?: WebAgentUIMessage[];
            isStreaming?: boolean;
          } | null = null;

          try {
            const probeRes = await fetch(
              `/api/sessions/${sessionId}/chats/${chatId}`,
              { cache: "no-store" },
            );
            if (probeRes.ok) {
              serverSnapshotData = (await probeRes.json()) as {
                status?: string;
                messages?: WebAgentUIMessage[];
                isStreaming?: boolean;
              };
              serverKnownStreaming = Boolean(serverSnapshotData?.isStreaming);
            }
          } catch {
            // Network probe failed; fall through to resumeStream() attempt.
          }

          if (retryGenerationRef.current !== retryGeneration) {
            return;
          }

          if (serverKnownStreaming === false && serverSnapshotData) {
            const isTerminalServerStatus =
              serverSnapshotData.status === "completed" ||
              serverSnapshotData.status === "failed" ||
              serverSnapshotData.status === "cancelled";
            if (
              strategy === "soft" &&
              chatInstance.status === "submitted" &&
              !isTerminalServerStatus
            ) {
              return;
            }
            if (
              chatInstance.status === "streaming" ||
              chatInstance.status === "submitted"
            ) {
              await stopLocalChatStream();
            }
            markReconnecting(false);

            const mergedMessages = serverSnapshotData.messages
              ? mergePreservingLocalWork(
                  serverSnapshotData.messages,
                  chatInstance.messages,
                )
              : chatInstance.messages;
            if (serverSnapshotData.messages) {
              chatRef.current.setMessages(mergedMessages);
            }
            clearChatWorkspaceStatus(chatId);
            triggerBillingSync();

            const lastMerged = mergedMessages[mergedMessages.length - 1];
            const lastIsCompletedNonErrorAssistant =
              lastMerged?.role === "assistant" &&
              lastMerged.parts.some(
                (part) =>
                  (part.type === "text" &&
                    part.text.trim().length > 0 &&
                    !isFriendlyChatErrorText(part.text)) ||
                  part.type.startsWith("tool-") ||
                  part.type === "reasoning",
              );

            if (serverSnapshotData.status === "cancelled") {
              markChatStoppedByUser(chatId);
              userStoppedRef.current = true;
              chatRef.current.clearError();
              return;
            }

            if (
              serverSnapshotData.status === "completed" ||
              (serverSnapshotData.status !== "failed" &&
                lastIsCompletedNonErrorAssistant)
            ) {
              chatRef.current.clearError();
              return;
            }

            if (userStoppedRef.current || isChatStoppedByUser(chatId)) {
              return;
            }

            // A failed run can contain already-applied external actions even
            // when its final message is missing. Passive recovery reconnects
            // or reconciles; only an explicit user Retry starts inference.
            if (opts?.auto) return;

            const retryAction = getDeadTurnRetryAction(
              mergedMessages,
              strategy === "hard" ? "hard" : "soft",
              Boolean(opts?.auto),
            );
            if (retryAction === "continue") {
              await chatRef.current.sendMessage({
                text: CONTINUE_AFTER_ERROR_PROMPT,
              });
            } else if (retryAction === "regenerate") {
              await chatRef.current.regenerate();
            }
            return;
          }

          // For soft auto-recovery, if another stream operation is already
          // active in the single-flight controller, never open a second stream.
          if (strategy === "soft" && streamControllerRef.current.isActive()) {
            return;
          }

          // Server confirmed an active stream (or probe failed and we are
          // attempting recovery). Now show the reconnecting indicator.
          markReconnecting(true);

          let messagesBeforeResume = chatInstance.messages;
          let lastMessageIdBeforeResume =
            messagesBeforeResume[messagesBeforeResume.length - 1]?.id;
          let didResume = false;
          const controller = streamControllerRef.current;
          const mayResume = () =>
            routeActiveRef.current &&
            streamControllerRef.current === controller &&
            retryGenerationRef.current === retryGeneration &&
            !userStoppedRef.current &&
            !isChatStoppedByUser(chatId);
          const resumeOutcome = await controller.runExclusive({
            kind: "resume",
            forceReplace: strategy === "hard" || strategy === "reconnect",
            abortPrevious: stopLocalChatStream,
            execute: async () => {
              if (!mayResume()) return;
              if (serverSnapshotData?.messages) {
                chatRef.current.setMessages(
                  mergePreservingLocalWork(
                    serverSnapshotData.messages,
                    chatInstance.messages,
                  ),
                );
              }
              messagesBeforeResume = chatInstance.messages;
              lastMessageIdBeforeResume =
                messagesBeforeResume[messagesBeforeResume.length - 1]?.id;
              // Release only when the reservation owns the exact reader and
              // snapshot, not while another reader is still settling.
              retryInFlightRef.current = false;
              didResume = true;
              await chatRef.current.resumeStream();
            },
          });
          if (!resumeOutcome.ran || !didResume || !mayResume()) return;

          const messagesAfterResume = chatInstance.messages;
          const lastMessageIdAfterResume =
            messagesAfterResume[messagesAfterResume.length - 1]?.id;
          const resumeAttachedToNothing =
            messagesAfterResume.length === messagesBeforeResume.length &&
            lastMessageIdAfterResume === lastMessageIdBeforeResume &&
            chatInstance.status !== "streaming" &&
            chatInstance.status !== "submitted";

          const shouldReconcileSnapshot =
            resumeAttachedToNothing ||
            chatInstance.status === "streaming" ||
            chatInstance.status === "submitted";

          if (shouldReconcileSnapshot) {
            try {
              const res = await fetch(
                `/api/sessions/${sessionId}/chats/${chatId}`,
                {
                  cache: "no-store",
                },
              );
              if (!res.ok) {
                return;
              }
              const data = (await res.json()) as {
                status?: string;
                messages?: WebAgentUIMessage[];
                isStreaming?: boolean;
              };
              if (!data?.isStreaming) {
                if (
                  chatInstance.status === "streaming" ||
                  chatInstance.status === "submitted"
                ) {
                  await stopLocalChatStream();
                }
                markReconnecting(false);
                const mergedMessages = data?.messages
                  ? mergePreservingLocalWork(
                      data.messages,
                      chatInstance.messages,
                    )
                  : chatInstance.messages;
                if (data?.messages) {
                  chatRef.current.setMessages(mergedMessages);
                }
                clearChatWorkspaceStatus(chatId);
                triggerBillingSync();

                if (data?.status === "cancelled") {
                  markChatStoppedByUser(chatId);
                  userStoppedRef.current = true;
                  chatRef.current.clearError();
                  return;
                }

                const lastMerged = mergedMessages[mergedMessages.length - 1];
                const lastIsCompletedNonErrorAssistant =
                  lastMerged?.role === "assistant" &&
                  lastMerged.parts.some(
                    (part) =>
                      (part.type === "text" &&
                        part.text.trim().length > 0 &&
                        !isFriendlyChatErrorText(part.text)) ||
                      part.type.startsWith("tool-") ||
                      part.type === "reasoning",
                  );

                if (
                  data?.status === "completed" ||
                  (data?.status !== "failed" &&
                    lastIsCompletedNonErrorAssistant)
                ) {
                  chatRef.current.clearError();
                  return;
                }

                if (userStoppedRef.current || isChatStoppedByUser(chatId)) {
                  return;
                }

                if (opts?.auto) return;
                const retryAction = getDeadTurnRetryAction(
                  mergedMessages,
                  strategy === "hard" ? "hard" : "soft",
                  Boolean(opts?.auto),
                );
                if (retryAction === "continue") {
                  await chatRef.current.sendMessage({
                    text: CONTINUE_AFTER_ERROR_PROMPT,
                  });
                } else if (retryAction === "regenerate") {
                  await chatRef.current.regenerate();
                }
                return;
              }
              if (resumeAttachedToNothing) {
                if (data?.messages) {
                  chatRef.current.setMessages(
                    mergePreservingLocalWork(
                      data.messages,
                      chatInstance.messages,
                    ),
                  );
                }
                chatRef.current.clearError();
                await streamControllerRef.current.runExclusive({
                  kind: "resume",
                  forceReplace: true,
                  abortPrevious: stopLocalChatStream,
                  execute: () => chatRef.current.resumeStream(),
                });
                return;
              }
            } catch {
              return;
            }

            if (
              !resumeAttachedToNothing ||
              userStoppedRef.current ||
              isChatStoppedByUser(chatId)
            ) {
              return;
            }

            if (opts?.auto) return;
            const retryAction = getDeadTurnRetryAction(
              messagesBeforeResume,
              strategy === "hard" ? "hard" : "soft",
              Boolean(opts?.auto),
            );
            if (retryAction === "continue") {
              await chatRef.current.sendMessage({
                text: CONTINUE_AFTER_ERROR_PROMPT,
              });
            } else if (retryAction === "regenerate") {
              await chatRef.current.regenerate();
            }
          }
        } catch (error) {
          console.error("[chat-runtime] retryChatStream failed", {
            chatId,
            strategy,
            error,
          });
        } finally {
          if (retryGenerationRef.current === retryGeneration) {
            retryInFlightRef.current = false;
            markReconnecting(false);
          }
        }
      })();
      // Accepted for asynchronous handling, not proof of resumption.
      return true;
    },
    [chatId, chatInstance, markReconnecting, sessionId, stopLocalChatStream],
  );

  // Clear workspace status when status transitions. Note: userStoppedRef is
  // NEVER cleared passively here — only by an explicit user send or manual Retry.
  useEffect(() => {
    if (chat.status === "submitted") {
      clearChatWorkspaceStatus(chatId);
      return;
    }

    if (chat.status === "ready" || chat.status === "error") {
      clearChatWorkspaceStatus(chatId);
    }
  }, [chat.status, chatId]);

  useEffect(() => {
    if (!workspaceStatus) {
      return;
    }

    const lastMessage = chat.messages[chat.messages.length - 1];
    if (lastMessage?.role === "assistant" && lastMessage.parts.length > 0) {
      clearChatWorkspaceStatus(chatId);
    }
  }, [chat.messages, chatId, workspaceStatus]);

  const clearWorkspaceStatus = useCallback(() => {
    clearChatWorkspaceStatus(chatId);
  }, [chatId]);

  // Reactive resume fallback.
  //
  // `useChat({ resume })` only evaluates its argument once at mount, based on
  // SSR-time `initialChatActiveStreamId`. That leaves a gap: if the user
  // submits a message, navigates away before the server persists
  // `activeStreamId`, and comes back quickly, the page can SSR with
  // `activeStreamId = null` even though a workflow is (or is about to be)
  // running. The server-side fix — having the workflow self-register its
  // runId on step 1 — means the slot becomes populated shortly after the
  // workflow starts executing, but we need to discover that from the client.
  //
  // Strategy: if we mounted without a known active stream AND the
  // conversation ends with an unanswered user message, probe the resume
  // endpoint a few times with backoff. `GET /api/chat/:id/stream` returns
  // 204 when there's no active stream (cheap), so this is safe to call
  // speculatively.
  useEffect(() => {
    const lastMessage = chatInstance.messages[chatInstance.messages.length - 1];
    const endsWithUserMessage = lastMessage?.role === "user";
    const isInitialStatusActive =
      initialChatStatus === "queued" ||
      initialChatStatus === "running" ||
      initialChatStatus === "sleeping" ||
      initialChatStatus === "resuming";
    const lastMessageIsError =
      lastMessage?.role === "assistant" &&
      Boolean(
        lastMessage.metadata?.turnError ||
        lastMessage.parts.some(
          (p) => p.type === "text" && isFriendlyChatErrorText(p.text),
        ),
      );
    // DB chat_messages.parts never persists AI SDK "step-finish"/"finish" markers,
    // so only treat an assistant tail as unfinished when the chat status in DB is
    // actually active and the message is not already an error notice.
    const hasUnfinishedAssistant =
      isInitialStatusActive &&
      lastMessage?.role === "assistant" &&
      !lastMessageIsError;

    // If there is no active stream recorded and no in-flight turn in SSR props,
    // still run a single immediate check against the server in case Next.js
    // router cache served stale SSR state after navigating away and back.
    if (
      !initialChatActiveStreamId &&
      !endsWithUserMessage &&
      !hasUnfinishedAssistant
    ) {
      let cancelled = false;
      void fetch(`/api/sessions/${sessionId}/chats/${chatId}`, {
        cache: "no-store",
      })
        .then(async (res) => {
          if (cancelled || !res.ok) return;
          const data = (await res.json()) as {
            status?: string;
            isStreaming?: boolean;
            messages?: WebAgentUIMessage[];
          };
          if (cancelled) return;
          if (data.status === "cancelled") {
            markChatStoppedByUser(chatId);
            userStoppedRef.current = true;
          }
          if (Array.isArray(data.messages) && data.messages.length > 0) {
            chat.setMessages(
              mergePreservingLocalWork(data.messages, chatInstance.messages),
            );
          }
          if (
            data.isStreaming &&
            data.status !== "cancelled" &&
            chatInstance.status === "ready" &&
            !streamControllerRef.current.isActive() &&
            !userStoppedRef.current &&
            !isChatStoppedByUser(chatId)
          ) {
            setIsReconnecting(true);
            await streamControllerRef.current.runExclusive({
              kind: "resume",
              forceReplace: false,
              execute: () => chatRef.current.resumeStream(),
            });
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setIsReconnecting(false);
        });
      return () => {
        cancelled = true;
      };
    }

    if (initialChatStatus === "cancelled" || isChatStoppedByUser(chatId)) {
      return;
    }

    let cancelled = false;
    // Because `useChat` runs with `resume: false`, this single-flight mount
    // effect is the SOLE owner of initial stream attachment (at 0ms when SSR
    // already knows `activeStreamId`), eliminating the mount race between
    // `useChat({ resume: true })` and `useStreamRecovery`.
    const delaysMs = shouldResumeOnMountRef.current
      ? [0, 1_500, 3_500, 7_000]
      : initialChatStatus === "queued"
        ? [150, 400, 800, 1_500, 3_000, 6_000]
        : [0, 1_000, 2_500, 5_500, 10_000];
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const attemptResume = async () => {
      if (
        cancelled ||
        retryInFlightRef.current ||
        streamControllerRef.current.isActive() ||
        userStoppedRef.current ||
        isChatStoppedByUser(chatId)
      ) {
        return;
      }

      // Skip if a local send / resume is already in flight for this chat.
      const status = chatInstance.status;
      if (status !== "ready") {
        return;
      }

      try {
        // GET /api/chat/:id/stream returns 204 when there's no active stream
        // (cheap no-op for the AI SDK) and 200 + stream bytes when one is
        // live. SingleFlightStreamController guarantees at most one stream runs.
        await streamControllerRef.current.runExclusive({
          kind: "resume",
          forceReplace: false,
          execute: () => chatRef.current.resumeStream(),
        });
      } catch {
        // Transient failure (network, stale session, etc.) — let the next
        // scheduled attempt retry.
      }
    };

    const schedule = (index: number) => {
      if (cancelled || index >= delaysMs.length) return;
      timeoutId = setTimeout(async () => {
        await attemptResume();
        if (cancelled) return;
        // Keep probing until budget exhausted. Once resume attaches to a
        // live stream, subsequent attempts self-skip via the controller & status guard.
        schedule(index + 1);
      }, delaysMs[index]);
    };

    schedule(0);

    return () => {
      cancelled = true;
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only probe; chatInstance/chat identities are stable per chatId
  }, [chatId, initialChatActiveStreamId]);

  // Cleanup: release per-route chat instances and abort local transport
  // connections so unmounted routes do not keep consuming client resources.
  //
  // Important: do NOT call chatInstance.stop() during route teardown.
  // stop() publishes a server stop signal; when users leave the page during
  // long-running tool/subagent work that would cancel generation and drop
  // persistence. We only stop explicitly via the UI stop action.
  useEffect(() => {
    return () => {
      cleanupChatRouteOnUnmount(chatId);
    };
  }, [chatId]);

  const activeTransport =
    managedTransport instanceof AbortableChatTransport
      ? managedTransport
      : transport;
  // Keep the ref in sync after commit (never during render).
  useEffect(() => {
    activeTransportRef.current = activeTransport;
  }, [activeTransport]);

  const getLastChunkReceivedAt = useCallback(
    () => activeTransport.getLastChunkReceivedAt(),
    [activeTransport],
  );

  const getLastUiChunkReceivedAt = useCallback(
    () => activeTransport.getLastUiChunkReceivedAt(),
    [activeTransport],
  );

  const getActiveWorkflowRunId = useCallback(
    () => activeTransport.getActiveWorkflowRunId(),
    [activeTransport],
  );

  const hasActiveSendMessages = useCallback(
    () => activeTransport.hasActiveSendMessages(),
    [activeTransport],
  );

  const isStreamOperationActive = useCallback(
    () =>
      streamControllerRef.current.isActive() ||
      activeTransport.hasActiveSendMessages(),
    [activeTransport],
  );

  return {
    chat: wrappedChat,
    stopChatStream,
    stopLocalChatStream,
    retryChatStream,
    getLastChunkReceivedAt,
    getLastUiChunkReceivedAt,
    getActiveWorkflowRunId,
    hasActiveSendMessages,
    isStreamOperationActive,
    isReconnecting,
    workspaceStatus,
    clearWorkspaceStatus,
  };
}
