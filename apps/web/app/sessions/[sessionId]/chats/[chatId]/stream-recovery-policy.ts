import type { WebAgentUIMessage } from "@/app/types";
import type { ChatUiStatus } from "@/lib/chat-streaming-state";

export const STREAM_RECOVERY_STALL_MS = 4_000;
export const STREAM_RECOVERY_MIN_INTERVAL_MS = 8_000;
export const SUBMITTED_PROBE_GRACE_MS = 15_000;
export const TERMINAL_SNAPSHOT_RETRY_MS = 10_000;

export type PassiveSnapshotReceipt = {
  chatId: string;
  stamp: string;
  attemptedAt: number;
};

/** A status probe is only an observation; a failed or skipped transcript
 * reconcile remains pending until the viewer applies a coherent snapshot. */
export function shouldRetryPassiveSnapshot(options: {
  pending: PassiveSnapshotReceipt | null;
  chatId: string;
  stamp: string;
  now: number;
}): boolean {
  return (
    options.pending?.chatId === options.chatId &&
    options.pending.stamp === options.stamp &&
    options.now - options.pending.attemptedAt >= TERMINAL_SNAPSHOT_RETRY_MS
  );
}

export type ChatStreamingProbeResponse = {
  chats: {
    id: string;
    isStreaming: boolean;
    activeStreamId?: string | null;
    lastSettledStreamId?: string | null;
    status?: string;
    updatedAt?: string;
    lastAssistantMessageAt?: string | null;
    assistantCheckpointRevision?: number | null;
    activeAssistantIdentity?: {
      workflowRunId: string;
      assistantMessageId: string;
    } | null;
  }[];
};

/** Use revision only when the active writer proves it supports it.
 * Pinned workflows from before the rollout can still write timestamps
 * without advancing the new default-zero revision. The marker is paired
 * to the current run, so a previous segment cannot opt its successor in.
 */
export function getEffectiveAssistantCheckpointRevision(
  chat: ChatStreamingProbeResponse["chats"][number],
): number | null | undefined {
  if (
    chat.isStreaming &&
    chat.activeStreamId &&
    (chat.activeAssistantIdentity?.workflowRunId !== chat.activeStreamId ||
      !chat.activeAssistantIdentity.assistantMessageId)
  ) {
    return undefined;
  }
  return chat.assistantCheckpointRevision;
}

export type TerminalSnapshotExpectation = {
  status: "completed" | "failed" | "cancelled";
  minimumRevision?: number;
  activeStreamId?: string | null;
  lastSettledStreamId?: string | null;
};

export function getTerminalSnapshotExpectation(
  chat?: ChatStreamingProbeResponse["chats"][number],
): TerminalSnapshotExpectation | undefined {
  if (
    !chat ||
    chat.isStreaming ||
    (chat.status !== "completed" &&
      chat.status !== "failed" &&
      chat.status !== "cancelled")
  )
    return undefined;
  const revision = chat.assistantCheckpointRevision;
  const activeStreamId = chat.activeStreamId;
  const lastSettledStreamId = chat.lastSettledStreamId;
  return {
    status: chat.status,
    ...(typeof revision === "number" &&
    Number.isSafeInteger(revision) &&
    revision >= 0
      ? { minimumRevision: revision }
      : {}),
    ...(typeof activeStreamId === "string" || activeStreamId === null
      ? { activeStreamId }
      : {}),
    ...(typeof lastSettledStreamId === "string" || lastSettledStreamId === null
      ? { lastSettledStreamId }
      : {}),
  };
}

/** A terminal observation can only be acknowledged by a matching settled
 * transcript at least as recent as that observed checkpoint. */
export function matchesTerminalSnapshotExpectation(
  snapshot: {
    isStreaming: boolean;
    status: string;
    chat: {
      assistantCheckpointRevision?: number;
      activeStreamId?: string | null;
      lastSettledStreamId?: string | null;
    };
  },
  expected: TerminalSnapshotExpectation,
): boolean {
  return (
    !snapshot.isStreaming &&
    snapshot.status === expected.status &&
    (expected.minimumRevision === undefined ||
      (typeof snapshot.chat.assistantCheckpointRevision === "number" &&
        Number.isSafeInteger(snapshot.chat.assistantCheckpointRevision) &&
        snapshot.chat.assistantCheckpointRevision >=
          expected.minimumRevision)) &&
    (expected.activeStreamId === undefined ||
      snapshot.chat.activeStreamId === expected.activeStreamId) &&
    (expected.lastSettledStreamId === undefined ||
      snapshot.chat.lastSettledStreamId === expected.lastSettledStreamId)
  );
}

export type StreamRecoveryDecision = "none" | "retry-error" | "probe";

/**
 * Whether recovery should be triggered on visibility/focus events.
 * `isVisibilityRecovery` is true when called from a visibilitychange or
 * focus event — in that case we also probe when the chat appears idle
 * ("ready") because the browser may have silently killed the connection
 * while the tab was backgrounded.
 */
export function getStreamRecoveryDecision(options: {
  now: number;
  lastRecoveryAt: number;
  status: ChatUiStatus;
  hasAssistantRenderableContent: boolean;
  inFlightStartedAt: number | null;
  isProbeInFlight: boolean;
  isVisibilityRecovery?: boolean;
  hasActiveSendMessages?: boolean;
  hasAutoRetriedCurrentError?: boolean;
  minIntervalMs?: number;
  stallMs?: number;
}): StreamRecoveryDecision {
  const {
    now,
    lastRecoveryAt,
    status,
    inFlightStartedAt,
    isProbeInFlight,
    isVisibilityRecovery = false,
    hasActiveSendMessages = false,
    hasAutoRetriedCurrentError = false,
    minIntervalMs = STREAM_RECOVERY_MIN_INTERVAL_MS,
  } = options;

  if (now - lastRecoveryAt < minIntervalMs) {
    return "none";
  }

  if (status === "error" && !hasAutoRetriedCurrentError) {
    return isProbeInFlight ? "none" : "retry-error";
  }
  // The one-shot attach latch limits retries, not read-only observation.
  // A Workflow can finish after its viewer's single soft attach failed.
  // Let visibility/poll events continue into the passive probe path.

  // When the tab regains visibility, network returns, or multi-device sync
  // runs, probe the server to check if a workflow is running or finished.
  if (isVisibilityRecovery) {
    if (isProbeInFlight) {
      return "none";
    }
    // Protect the initial POST /api/chat submission window before
    // persistLatestUserMessage / claimChatActiveStreamId completes, so
    // seeing isStreaming: false doesn't abort the active submit. Always bound
    // this guard to SUBMITTED_PROBE_GRACE_MS so a hung POST stream that never
    // transitions to "streaming" still recovers automatically instead of
    // disabling recovery polling forever.
    const withinSubmittedGrace =
      inFlightStartedAt !== null
        ? now - inFlightStartedAt < SUBMITTED_PROBE_GRACE_MS
        : hasActiveSendMessages;
    if (status === "submitted" && withinSubmittedGrace) {
      return "none";
    }
    return "probe";
  }

  return "none";
}

/** Only a newly observed active server owner gets another passive attach
 * while the client remains errored. Checkpoint changes on the same run
 * are not a reason to continually open replacement readers. */
export function shouldAttachErroredServerStream(options: {
  operationActive: boolean;
  previouslyAttached: boolean;
  previousAttachedStreamId: string | null;
  serverActiveStreamId: string | null;
}): boolean {
  return (
    !options.operationActive &&
    (!options.previouslyAttached ||
      options.previousAttachedStreamId !== options.serverActiveStreamId)
  );
}

export function shouldScheduleStallRecovery(options: {
  isChatInFlight: boolean;
  hasAssistantRenderableContent: boolean;
  isDocumentVisible: boolean;
}): boolean {
  void options;

  return false;
}

export function getStreamRecoveryDelayMs(options: {
  now: number;
  inFlightStartedAt: number | null;
  stallMs?: number;
}): number {
  const {
    now,
    inFlightStartedAt,
    stallMs = STREAM_RECOVERY_STALL_MS,
  } = options;
  const elapsed = inFlightStartedAt === null ? 0 : now - inFlightStartedAt;
  return Math.max(0, stallMs - elapsed);
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isChatStreamingProbeResponse(
  value: unknown,
): value is ChatStreamingProbeResponse {
  if (!isObjectRecord(value)) {
    return false;
  }

  const chats = value["chats"];
  if (!Array.isArray(chats)) {
    return false;
  }

  return chats.every(
    (chat) =>
      isObjectRecord(chat) &&
      typeof chat["id"] === "string" &&
      typeof chat["isStreaming"] === "boolean",
  );
}

// --- Dead-turn retry action (continue / regenerate / none) ---------------
//
// Owner-reported bug (2026-09-13): when a turn dies from a gateway error
// mid-response and the user hits the Retry button, the old behavior
// always called `chat.regenerate()` -- which DELETES the partial
// assistant message and re-runs the whole turn from the last user
// message. Result: the agent visibly repeats everything it had already
// said/done (burning the same tool calls and tokens again), and if the
// gateway error is still live it dies the exact same way -- so retrying
// "doesn't continue" either.
//
// Second pass, same day (owner: "improve the whole retry process, both
// retries"): the decision is now strategy-aware and shared by BOTH the
// manual Retry button ("hard") and automatic recovery ("soft" --
// visibility/focus/online events, the stall watchdog). The server
// already sanitizes dangling tool calls (convertMessages runs with
// ignoreIncompleteToolErrors) and persists the client's assistant
// messages (persistAssistantMessagesWithToolResults in POST
// /api/chat), so a continued turn picks up mid-task cleanly.
//
// Action semantics:
// - "continue": the dead turn left real partial work (completed tool
//   calls, data parts, or real text that isn't just the friendly error
//   notice) -- send CONTINUE_AFTER_ERROR_PROMPT so the model picks up
//   where it stopped. HARD/MANUAL ONLY (2026-10-13, owner: an
//   automatically injected synthetic user message reads as a fake
//   chat bubble and confused both the history and the model -- it
//   "automatically sent and told the AI to continue"). Soft recovery
//   never continues: it leaves the error visible for the user to tap
//   Retry.
// - "regenerate": nothing worth keeping (turn died before any output,
//   or the last assistant message is just the persisted error notice) --
//   drop the dead turn and re-run it. MANUAL ONLY: a full re-run spends
//   the user's tokens again, so automatic recovery must never fire this
//   on its own.
// - "none": dead turn, nothing worth continuing, and we're in auto
//   recovery -- do nothing and keep the error visible for the user.
//
// Stacking guard: if the LAST message is already a failed
// CONTINUE_AFTER_ERROR_PROMPT (a previous continue attempt errored out
// before producing any new assistant message), never stack a second
// continuation message on top of it. Soft does nothing (the user can
// still tap Retry); hard resubmits the existing prompt via
// `regenerate()`, which for a trailing user message keeps it in
// history and re-submits it (verified against the SDK's regenerate()
// implementation) -- so the partial assistant work below it survives.

export const CONTINUE_AFTER_ERROR_PROMPT = "";

export type RetryStrategy = "hard" | "soft";

export type DeadTurnRetryAction = "continue" | "regenerate" | "none";

/**
 * Decides what to do once we know the server-side stream for the
 * current turn is dead (resumeStream() attached to nothing).
 * Never injects synthetic user continuation messages into the chat.
 */
export function getDeadTurnRetryAction(
  messages: WebAgentUIMessage[],
  strategy: RetryStrategy,
  automatic = false,
): DeadTurnRetryAction {
  if (automatic) return "none";
  const last = messages[messages.length - 1];
  if (!last || last.role !== "assistant") {
    return strategy === "hard" ? "regenerate" : "none";
  }
  return strategy === "hard" ? "regenerate" : "none";
}
