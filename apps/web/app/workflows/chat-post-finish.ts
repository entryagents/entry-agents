import { normalizeCacheWriteInputTokens } from "@/lib/usage/cache-write";
import type { AvailableModelCost } from "@/lib/models";
import type { ContinuationModelProjection } from "@/lib/compact/model-projection";
import type { LanguageModelUsage, UIMessageChunk } from "ai";
import { isToolUIPart } from "@/lib/chat/ui-part-guards";
import type { SandboxState, Sandbox } from "@entry-agents/sandbox";
import { withoutUndefined } from "@/app/workflows/serialization";
import type { WebAgentUIMessage } from "@/app/types";
import type { AutoCommitResult } from "@/lib/chat/auto-commit-direct";
import type { AutoCreatePrResult } from "@/lib/chat/auto-pr-direct";
import { buildLifecycleActivityUpdate } from "@/lib/sandbox/lifecycle";
import { dedupeMessageParts } from "@/lib/chat/dedupe-message-reasoning";
import {
  buildScrubbedFallbackMessage,
  extractPostgresErrorInfo,
  isPostgresEncodingError,
  sanitizeMessageForDatabase,
  sanitizePostgresJsonValue,
  stripPostgresUnsafeUnicode,
} from "@/lib/chat/sanitize-db-message";

import type {
  WorkflowRunStatus,
  WorkflowRunStepTiming,
} from "@/lib/db/workflow-runs";
import type { Session as AuthSession } from "@/lib/session/types";

const cachedInputTokensFor = (usage: LanguageModelUsage) =>
  usage.inputTokenDetails?.cacheReadTokens ?? usage.cachedInputTokens ?? 0;

/** Input is always total prompt tokens. Normalized SDK cache details are
 * disjoint portions of that total; a missing receipt stays NULL. */
function usageEventTokensFor(usage: LanguageModelUsage) {
  const tokens = {
    inputTokens: usage.inputTokens ?? 0,
    cachedInputTokens: cachedInputTokensFor(usage),
    cacheWriteInputTokens: usage.inputTokenDetails?.cacheWriteTokens,
    outputTokens: usage.outputTokens ?? 0,
  };
  return {
    ...tokens,
    cacheWriteInputTokens: normalizeCacheWriteInputTokens(tokens),
  };
}

type UsageByModel = {
  usage: LanguageModelUsage;
  toolCallCount: number;
  estimatedCostUsd: number | null;
};

function filterNewTaskUsageEvents<T extends { toolCallId?: string }>(
  currentEvents: T[],
  baselineEvents: T[],
): T[] {
  const existingToolCallIds = new Set<string>();
  let existingEventsWithoutIds = 0;

  for (const event of baselineEvents) {
    const toolCallId =
      typeof event.toolCallId === "string" ? event.toolCallId : undefined;

    if (toolCallId) {
      existingToolCallIds.add(toolCallId);
    } else {
      existingEventsWithoutIds += 1;
    }
  }

  let skippedWithoutIds = 0;
  const deltaEvents: T[] = [];

  for (const event of currentEvents) {
    const toolCallId =
      typeof event.toolCallId === "string" ? event.toolCallId : undefined;

    if (toolCallId) {
      if (existingToolCallIds.has(toolCallId)) {
        continue;
      }

      // Rehydrated/repeated tool parts can contain the same output twice.
      // One stable tool call is one task receipt, including on a new run.
      existingToolCallIds.add(toolCallId);
      deltaEvents.push(event);
      continue;
    }

    if (skippedWithoutIds < existingEventsWithoutIds) {
      skippedWithoutIds += 1;
      continue;
    }

    deltaEvents.push(event);
  }

  return deltaEvents;
}

/**
 * Shared Node-side implementation called directly inside `"use step"` functions
 * (`persistUserMessage`, `persistInputMessages`, `dequeueNextQueuedUserMessageStep`)
 * so a step never invokes another `"use step"` function (avoiding nested step
 * overhead in the Workflow DevKit runtime).
 */
export { extractPostgresErrorInfo };

export async function persistUserMessageInternal(
  chatId: string,
  message: WebAgentUIMessage,
  required = false,
): Promise<void> {
  "use step";

  if (message.role !== "user") {
    return;
  }

  try {
    const {
      createChatMessageIfNotExists,
      getChatMessageByIdForChat,
      isFirstChatMessage,
      touchChat,
      updateChat,
    } = await import("@/lib/db/sessions");
    const {
      prepareUserIngressBody,
      userIngressBodyMetadata,
      existingUserIngressBodyMatches,
    } = await import("@/lib/chat/user-ingress-body");
    const body = prepareUserIngressBody(message);
    const created = await createChatMessageIfNotExists({
      id: message.id,
      chatId,
      role: "user",
      parts: body.sanitized,
      metadata: userIngressBodyMetadata(body),
    });

    if (!created) {
      const existing = await getChatMessageByIdForChat(body.id, chatId);
      if (!existing || !existingUserIngressBodyMatches(existing, body)) {
        throw new Error("Saved user message could not be confirmed");
      }
      return;
    }

    await touchChat(chatId);

    const shouldSetTitle = await isFirstChatMessage(chatId, created.id);
    if (!shouldSetTitle) {
      return;
    }

    const textContent = stripPostgresUnsafeUnicode(
      message.parts
        .filter(
          (part): part is { type: "text"; text: string } =>
            part.type === "text",
        )
        .map((part) => part.text)
        .join(" ")
        .trim(),
    ).trim();

    if (textContent.length === 0) {
      return;
    }

    const title = stripPostgresUnsafeUnicode(
      textContent.length > 80 ? `${textContent.slice(0, 80)}...` : textContent,
    );
    await updateChat(chatId, { title });
  } catch (error) {
    console.error("[workflow] Failed to persist user message:", error);
    if (required) throw error;
  }
}

export async function persistUserMessage(
  chatId: string,
  message: WebAgentUIMessage,
): Promise<void> {
  "use step";

  await persistUserMessageInternal(chatId, message, true);
}

export async function persistAssistantMessageWithToolResultsInternal(
  chatId: string,
  message: WebAgentUIMessage,
): Promise<void> {
  "use step";

  if (message.role !== "assistant") {
    return;
  }

  const hasToolResults = message.parts.some(
    (part) =>
      isToolUIPart(part) &&
      (part.state === "output-available" ||
        part.state === "output-error" ||
        part.state === "approval-responded"),
  );

  if (!hasToolResults) {
    return;
  }

  try {
    const { upsertChatMessageScoped } = await import("@/lib/db/sessions");
    const dedupedMessage = dedupeMessageParts(message);
    const sanitized = sanitizeMessageForDatabase(dedupedMessage);
    const result = await upsertChatMessageScoped({
      id: dedupedMessage.id,
      chatId,
      role: "assistant",
      parts: sanitized,
      metadata: sanitized.metadata
        ? sanitizePostgresJsonValue(withoutUndefined(sanitized.metadata))
        : undefined,
    });

    if (result.status === "conflict") {
      throw new Error("Assistant tool-result message ID scope conflict");
    }
  } catch (error) {
    console.error(
      "[workflow] Failed to persist assistant message with tool results:",
      error,
    );
    throw error;
  }
}

export async function persistAssistantMessageWithToolResults(
  chatId: string,
  message: WebAgentUIMessage,
): Promise<void> {
  "use step";

  await persistAssistantMessageWithToolResultsInternal(chatId, message);
}

export async function persistAssistantMessageInternal(
  chatId: string,
  message: WebAgentUIMessage,
  workflowRunId?: string,
): Promise<void> {
  "use step";

  try {
    const {
      touchChatRunHeartbeat,
      updateChatAssistantActivity,
      upsertChatMessageScoped,
    } = await import("@/lib/db/sessions");
    const dedupedMessage = dedupeMessageParts(message);
    const sanitized = sanitizeMessageForDatabase(dedupedMessage);
    const result = await upsertChatMessageScoped(
      {
        id: dedupedMessage.id,
        chatId,
        role: "assistant",
        parts: sanitized,
        metadata: sanitized.metadata
          ? sanitizePostgresJsonValue(withoutUndefined(sanitized.metadata))
          : undefined,
      },
      { workflowRunId },
    );

    if (result.status === "conflict") {
      console.warn(
        `[workflow] Skipped assistant upsert due to ID scope conflict: ${message.id}`,
      );
    } else {
      if (result.status === "inserted") {
        await updateChatAssistantActivity(chatId, new Date());
      }
      await touchChatRunHeartbeat?.(chatId, workflowRunId);
    }
  } catch (error) {
    console.error("[workflow] Failed to persist assistant message:", error);
  }
}

export async function persistAssistantMessage(
  chatId: string,
  message: WebAgentUIMessage,
  workflowRunId?: string,
): Promise<void> {
  "use step";

  await persistAssistantMessageInternal(chatId, message, workflowRunId);
}

/** Atomically attach a terminal failure notice to the exact currently owned
 * assistant. The database, not a stale workflow frame, selects the latest
 * checkpoint and fences off subsequent writes by clearing the stream. */
export async function persistUnconfirmedAssistantFailureStep(
  chatId: string,
  fallback: WebAgentUIMessage,
  workflowRunId: string,
  errorText: string,
): Promise<
  { kind: "settled"; message: WebAgentUIMessage } | { kind: "conflict" }
> {
  "use step";

  try {
    const {
      upsertChatMessageAndClearActiveStream,
      updateChatAssistantActivity,
    } = await import("@/lib/db/sessions");
    const sanitized = sanitizeMessageForDatabase(dedupeMessageParts(fallback));
    const result = await upsertChatMessageAndClearActiveStream(
      {
        id: fallback.id,
        chatId,
        role: "assistant",
        parts: sanitized,
        metadata: sanitized.metadata
          ? sanitizePostgresJsonValue(withoutUndefined(sanitized.metadata))
          : undefined,
      },
      workflowRunId,
      { finalizeStatus: "failed", unconfirmedFailureNotice: errorText },
    );
    if (result.status === "conflict" || !result.chatFinalized)
      return { kind: "conflict" };
    await updateChatAssistantActivity(chatId, new Date()).catch(() => {});
    return {
      kind: "settled",
      message: withoutUndefined({
        ...normalizeStoredChatMessage(result.message),
        id: result.message.id,
        role: "assistant" as const,
      }),
    };
  } catch (error) {
    console.warn(
      "[workflow] Failed to settle unconfirmed assistant failure:",
      error,
    );
    throw error;
  }
}

/**
 * Atomic final persist (upstream open-agents #845): the assistant
 * message, the activeStreamId clear and the requested terminal
 * status commit together in one transaction, closing the
 * refresh-replay window between them. The status write is guarded by
 * stream-pointer ownership, so a stale finishing run can never
 * overwrite a newer run's "queued"/"running" (or the stop route's
 * "cancelled").
 */
export async function persistFinalAssistantMessage(
  chatId: string,
  message: WebAgentUIMessage,
  workflowRunId: string,
  finalizeStatus: "completed" | "failed" = "completed",
): Promise<boolean> {
  "use step";

  const dedupedMessage = dedupeMessageParts(message);
  let sanitized: ReturnType<typeof sanitizeMessageForDatabase>;
  let upsertChatMessageAndClearActiveStream: (typeof import("@/lib/db/sessions"))["upsertChatMessageAndClearActiveStream"];
  let updateChatAssistantActivity: (typeof import("@/lib/db/sessions"))["updateChatAssistantActivity"];
  try {
    const dbSessions = await import("@/lib/db/sessions");
    upsertChatMessageAndClearActiveStream =
      dbSessions.upsertChatMessageAndClearActiveStream;
    updateChatAssistantActivity = dbSessions.updateChatAssistantActivity;
    sanitized = sanitizeMessageForDatabase(dedupedMessage);
  } catch (error) {
    console.error(
      "[workflow] Failed to persist final assistant message:",
      error,
    );
    throw error;
  }
  const safeMetadata = sanitized.metadata
    ? sanitizePostgresJsonValue(withoutUndefined(sanitized.metadata))
    : undefined;

  try {
    const result = await upsertChatMessageAndClearActiveStream(
      {
        id: dedupedMessage.id,
        chatId,
        role: "assistant",
        parts: sanitized,
        metadata: safeMetadata,
      },
      workflowRunId,
      { finalizeStatus },
    );

    if (result.status === "conflict") {
      console.warn(
        `[workflow] Final assistant persist lost ownership or ID scope: ${message.id}`,
      );
      return false;
    } else if (result.status === "inserted" || result.status === "updated") {
      await updateChatAssistantActivity(chatId, new Date());
    }

    // chatFinalized is false when the stream pointer moved to a newer run
    // between this run's steps: the guarded terminal write inside the
    // transaction was skipped, leaving the newer run's status untouched.
    // Nothing else to do here -- the newer run owns the chat from now on.
    if (!result.chatFinalized) {
      console.warn(
        `[workflow] Final persist skipped terminal status for chat ${chatId}: stream pointer moved to a newer run`,
      );
    }
    return result.chatFinalized;
  } catch (error) {
    const pgInfo = extractPostgresErrorInfo(error);
    console.error(
      "[workflow] Failed to persist final assistant message:",
      pgInfo,
      error,
    );

    if (isPostgresEncodingError(pgInfo)) {
      const fallbackMessage = buildScrubbedFallbackMessage(sanitized);
      const fallbackMetadata = fallbackMessage.metadata
        ? sanitizePostgresJsonValue(withoutUndefined(fallbackMessage.metadata))
        : undefined;
      let fallbackResult: Awaited<
        ReturnType<typeof upsertChatMessageAndClearActiveStream>
      >;
      try {
        fallbackResult = await upsertChatMessageAndClearActiveStream(
          {
            id: fallbackMessage.id,
            chatId,
            role: "assistant",
            parts: fallbackMessage.parts,
            metadata: fallbackMetadata,
          },
          workflowRunId,
          { finalizeStatus },
        );
      } catch (fallbackError) {
        // The fallback itself failed; log it and rethrow the original encoding
        // error so the caller still sees the root cause.
        console.error(
          "[workflow] Fallback persist of final assistant message failed:",
          extractPostgresErrorInfo(fallbackError),
          fallbackError,
        );
        throw error;
      }
      if (fallbackResult.status === "conflict") {
        console.warn(
          `[workflow] Fallback skipped assistant persist due to ownership or ID scope: ${message.id}`,
        );
        return false;
      } else if (
        fallbackResult.status === "inserted" ||
        fallbackResult.status === "updated"
      ) {
        try {
          await updateChatAssistantActivity(chatId, new Date());
        } catch (activityError) {
          console.warn(
            "[workflow] Fallback activity update failed:",
            activityError,
          );
        }
      }
      if (!fallbackResult.chatFinalized) {
        console.warn(
          `[workflow] Fallback final persist skipped terminal status for chat ${chatId}: stream pointer moved to a newer run`,
        );
      }
      return fallbackResult.chatFinalized;
    }

    throw error;
  }
}

export async function refreshLifecycleActivity(
  sessionId: string,
): Promise<void> {
  "use step";

  try {
    const { updateSession } = await import("@/lib/db/sessions");
    await updateSession(sessionId, buildLifecycleActivityUpdate(new Date()));
  } catch (error) {
    console.error("[workflow] Failed to refresh lifecycle activity:", error);
  }
}

export async function kickSandboxLifecycleStep(
  sessionId: string,
): Promise<void> {
  "use step";

  try {
    const { runKickSandboxLifecycleWorkflow } =
      await import("@/lib/sandbox/lifecycle-kick");
    await runKickSandboxLifecycleWorkflow({
      sessionId,
      reason: "turn-finished",
    });
  } catch (error) {
    console.error(
      "[workflow] Failed to kick sandbox lifecycle workflow:",
      error,
    );
  }
}

/** The provisioner and command gate own live state. Finalization may use
 * that handle only if the authoritative current row still matches. Never
 * reconnect or overwrite lifecycle state just because a turn ended. */
export async function persistSandboxState(
  sessionId: string,
  sandboxState: SandboxState,
): Promise<SandboxState | null> {
  "use step";
  try {
    const [
      { getSessionById },
      { getSandboxRuntimeHandle },
      { isVerifiedDemandWorkspace },
    ] = await Promise.all([
      import("@/lib/db/sessions"),
      import("@/lib/billing/sandbox-limits"),
      import("@/lib/sandbox/workspace-demand-gate"),
    ]);
    const current = await getSessionById(sessionId);
    const handle = getSandboxRuntimeHandle(sandboxState);
    if (
      !current ||
      !isVerifiedDemandWorkspace(current) ||
      !handle ||
      getSandboxRuntimeHandle(current.sandboxState) !== handle
    )
      return null;
    return current.sandboxState;
  } catch (error) {
    console.error("[workflow] Failed to verify final workspace state:", error);
    return null;
  }
}

const ACTIVE_STREAM_CLEAR_MAX_ATTEMPTS = 3;
const ACTIVE_STREAM_CLEAR_RETRY_DELAY_MS = 50;

export async function clearActiveStream(
  chatId: string,
  workflowRunId: string,
): Promise<void> {
  "use step";

  for (
    let attempt = 1;
    attempt <= ACTIVE_STREAM_CLEAR_MAX_ATTEMPTS;
    attempt++
  ) {
    try {
      const { compareAndSetChatActiveStreamId } =
        await import("@/lib/db/sessions");
      // Clear and terminal fallback commit in one owner-guarded update.
      // A newer run cannot claim between the clear and failed-status write.
      await compareAndSetChatActiveStreamId(chatId, workflowRunId, null, {
        failIfActive: true,
      });
      return;
    } catch (error) {
      if (attempt === ACTIVE_STREAM_CLEAR_MAX_ATTEMPTS) {
        console.error("[workflow] Failed to clear activeStreamId:", error);
        return;
      }

      await delay(ACTIVE_STREAM_CLEAR_RETRY_DELAY_MS);
    }
  }
}

export async function settleManagedReviewClosureStep(
  scope: import("@/lib/db/pr-review-closure").ManagedReviewRunScope,
  result: { costUsd: number; durationMs: number },
): Promise<import("@/lib/db/pr-review-closure").ManagedClosureSettlement> {
  "use step";
  const { settleManagedReviewClosure } =
    await import("@/lib/db/pr-review-closure");
  return settleManagedReviewClosure(scope, result);
}

export async function finalizeAbortedChatStep(
  chatId: string,
  workflowRunId: string,
): Promise<void> {
  "use step";

  try {
    const { compareAndSetChatActiveStreamId, setChatRunStatus } =
      await import("@/lib/db/sessions");
    await setChatRunStatus(chatId, "cancelled", {
      onlyIfActiveStreamId: workflowRunId,
    });
    await compareAndSetChatActiveStreamId(chatId, workflowRunId, null);
  } catch (error) {
    console.error("[workflow] Failed to finalize aborted chat:", error);
  }
}

export async function cancelWorkflowRunStep(
  workflowRunId: string,
): Promise<void> {
  "use step";

  try {
    const { getRun } = await import("workflow/api");
    await getRun(workflowRunId).cancel();
  } catch (error) {
    const { isDefinitelyGoneRunError } =
      await import("@/lib/workflow-run-recovery");
    if (!isDefinitelyGoneRunError(error)) {
      console.warn(
        `[workflow] Best-effort cancelWorkflowRunStep failed for ${workflowRunId}:`,
        error,
      );
    }
  }
}

const BILLING_TURN_RELEASE_MAX_ATTEMPTS = 3;
const BILLING_TURN_RELEASE_RETRY_DELAY_MS = 50;

/**
 * Releases the per-user billing-turn lock (see claimUserBillingTurn in
 * credit-ledger.ts) so a later turn for the same user isn't blocked.
 * Mirrors clearActiveStream's retry-then-log-and-move-on pattern: never
 * throws, since a stuck lock self-heals via the staleness fallback
 * anyway -- this is just the fast path.
 */
export async function reconcileSessionStatusStep(
  sessionId: string,
  status: "completed" | "failed",
  telemetrySnapshot?: import("./workflow-telemetry-tracker").WorkflowTelemetrySnapshot,
  failureReason?: string | null,
): Promise<{ reconciled: boolean; telemetryPersisted: boolean }> {
  "use step";
  let reconcileOk = true;
  let telemetryOk = true;
  try {
    const tasks: Array<Promise<unknown>> = [
      import("@/lib/db/sessions")
        .then(({ reconcileSessionStatus }) =>
          reconcileSessionStatus(sessionId, status, failureReason),
        )
        .catch((err) => {
          reconcileOk = false;
          console.error("[workflow] Failed to reconcile session status:", err);
        }),
    ];
    if (telemetrySnapshot) {
      tasks.push(
        import("@/lib/db/workflow-telemetry")
          .then(({ recordWorkflowRunTelemetry }) =>
            recordWorkflowRunTelemetry(telemetrySnapshot),
          )
          .catch((err) => {
            telemetryOk = false;
            console.warn(
              "[workflow] Best-effort recordWorkflowRunTelemetry failed:",
              err,
            );
          }),
      );
    }
    await Promise.all(tasks);
  } catch (error) {
    reconcileOk = false;
    telemetryOk = false;
    console.error("[workflow] Failed to reconcile session status:", error);
  }
  return {
    reconciled: reconcileOk,
    telemetryPersisted: telemetryOk,
  };
}

export async function releaseUserBillingTurnStep(
  userId: string,
  workflowRunId: string,
): Promise<void> {
  "use step";

  for (
    let attempt = 1;
    attempt <= BILLING_TURN_RELEASE_MAX_ATTEMPTS;
    attempt++
  ) {
    try {
      const { releaseUserBillingTurn } =
        await import("@/lib/billing/credit-ledger");
      await releaseUserBillingTurn(userId, workflowRunId);
      return;
    } catch (error) {
      if (attempt === BILLING_TURN_RELEASE_MAX_ATTEMPTS) {
        console.error("[workflow] Failed to release billing turn lock:", error);
        return;
      }

      await delay(BILLING_TURN_RELEASE_RETRY_DELAY_MS);
    }
  }
}

const ACTIVE_STREAM_CLAIM_MAX_ATTEMPTS = 3;
const ACTIVE_STREAM_CLAIM_RETRY_DELAY_MS = 50;

export type ClaimActiveStreamResult = "claimed" | "conflict" | "error";

/**
 * First-step self-registration of the workflow's runId onto the chat.
 *
 * The HTTP handler that called `start()` also tries to write activeStreamId
 * via `compareAndSetChatActiveStreamId`, but that write is best-effort: if
 * the handler is killed (client disconnect → runtime teardown, unhandled
 * exception, etc.) between `start()` and its CAS, the workflow runs to
 * completion with activeStreamId never set, and the chat page can't resume.
 *
 * Running this as the workflow's first step ties activeStreamId existence to
 * workflow existence: as long as the workflow is running, the slot is
 * claimed. Idempotent with the handler's CAS — whichever writes first wins,
 * the other is a no-op.
 *
 * Returns:
 * - `"claimed"` when the slot is now owned by this workflow run.
 * - `"conflict"` when a different run already owns the slot.
 * - `"error"` when the claim could not be persisted after retries.
 */
export async function claimActiveStream(
  chatId: string,
  workflowRunId: string,
  writable: WritableStream<UIMessageChunk> | undefined,
  messageId: string | undefined,
  previousWorkflowRunId: string | undefined,
  userMessageMarker: { id: string; text: string } | null,
  stagedSegment?: {
    userId: string;
    sessionId: string;
    assistantId: string;
    sourceRunId: string;
    intentId: string;
    nextStepOffset: number;
    launchDigest: string;
  },
): Promise<ClaimActiveStreamResult> {
  "use step";

  const emitStartChunks = async (): Promise<void> => {
    if (!writable || (!messageId && !userMessageMarker)) return;
    const writer = writable.getWriter();
    try {
      if (messageId) {
        await writer.write({ type: "start", messageId });
      }
      if (userMessageMarker) {
        await writer.write({
          type: "data-user-message",
          data: userMessageMarker,
          id: userMessageMarker.id,
        } as UIMessageChunk);
      }
    } finally {
      writer.releaseLock();
    }
  };

  const verifyLegacyOwnership = async (): Promise<boolean> => {
    const { getChatById } = await import("@/lib/db/sessions");
    const current = await getChatById(chatId, { runControlOnly: true });
    return (
      current?.status === "running" && current.activeStreamId === workflowRunId
    );
  };

  const verifyStagedAdmission = async (): Promise<boolean> => {
    if (!stagedSegment) return false;
    const { durableSegmentHandoffEnabled } =
      await import("@/lib/chat/segment-handoff-gate");
    const { verifySegmentSuccessorAdmission } =
      await import("@/lib/db/segment-handoff-intent");
    return (
      durableSegmentHandoffEnabled() &&
      messageId === stagedSegment.assistantId &&
      (await verifySegmentSuccessorAdmission({
        ...stagedSegment,
        chatId,
        workflowRunId,
      })) === "admitted"
    );
  };

  for (
    let attempt = 1;
    attempt <= ACTIVE_STREAM_CLAIM_MAX_ATTEMPTS;
    attempt++
  ) {
    try {
      let ok: boolean;
      if (stagedSegment) {
        // A staged child is already bound by the app admission transaction.
        // It may not exploit the legacy empty/previous-stream self-claim.
        ok = await verifyStagedAdmission();
      } else {
        const { claimChatActiveStreamAndMarkRunning } =
          await import("@/lib/db/sessions");
        ok = await claimChatActiveStreamAndMarkRunning(
          chatId,
          workflowRunId,
          previousWorkflowRunId,
          messageId,
        );
      }
      if (!ok) {
        console.warn(
          "[workflow] activeStreamId slot owned by a different run or chat was cancelled:",
          { chatId, workflowRunId },
        );
        return "conflict";
      }
      try {
        await emitStartChunks();
      } catch {
        // Presentation failure is not a failed DB claim. Repeating the
        // ownership CAS here can reacquire a vacated slot, while re-emitting
        // start/marker could duplicate a partially delivered frame. Read
        // back the exact owner; never restart or authorize an unknown owner.
        console.warn("[workflow] Start marker unavailable; verifying owner");
        try {
          if (stagedSegment) {
            return (await verifyStagedAdmission()) ? "claimed" : "conflict";
          }
          return (await verifyLegacyOwnership()) ? "claimed" : "conflict";
        } catch {
          return "conflict";
        }
      }
      return "claimed";
    } catch (error) {
      if (attempt === ACTIVE_STREAM_CLAIM_MAX_ATTEMPTS) {
        console.error("[workflow] Failed to claim activeStreamId:", error);
        if (stagedSegment) return "conflict";
        // A database failure may mean the CAS committed but its acknowledgement
        // was lost. Only an independent, positive same-run readback authorizes
        // inference and the presentation marker. Unknown or competing ownership
        // cannot act as a non-resumable fallback.
        try {
          if (!(await verifyLegacyOwnership())) return "error";
          try {
            await emitStartChunks();
          } catch {
            return (await verifyLegacyOwnership()) ? "claimed" : "error";
          }
          return "claimed";
        } catch {
          return "error";
        }
      }

      await delay(ACTIVE_STREAM_CLAIM_RETRY_DELAY_MS);
    }
  }

  return "error";
}

function delay(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function recordWorkflowUsage(
  userId: string,
  modelId: string | undefined,
  totalUsage: LanguageModelUsage | undefined,
  responseMessage: WebAgentUIMessage,
  previousResponseMessage?: WebAgentUIMessage,
  workflowRun?: {
    workflowRunId: string;
    chatId: string;
    sessionId: string;
    status: WorkflowRunStatus;
    startedAt: string;
    finishedAt: string;
    totalDurationMs: number;
    stepTimings: WorkflowRunStepTiming[];
    errorMessage?: string;
    snapTrainingExecution?: {
      userMessageId: string;
      outcome: import("@/lib/model-routing/snap-training-execution").SnapObservedOutcome;
    };
  },
): Promise<void> {
  "use step";

  // Reuse existing terminal metadata and attribution. The training store
  // independently checks the settled native origin and current consent. No
  // full-message reread, extra normal-user query or raw prompt/tool payload.
  if (workflowRun?.snapTrainingExecution) {
    try {
      const [
        { projectSnapExecutionObservation },
        { recordOwnSnapExecutionObservation },
      ] = await Promise.all([
        import("@/lib/model-routing/snap-training-execution"),
        import("@/lib/model-routing/snap-training-store"),
      ]);
      await recordOwnSnapExecutionObservation({
        userId,
        sessionId: workflowRun.sessionId,
        chatId: workflowRun.chatId,
        userMessageId: workflowRun.snapTrainingExecution.userMessageId,
        assistantMessageId: responseMessage.id,
        workflowRunId: workflowRun.workflowRunId,
        observation: projectSnapExecutionObservation(
          workflowRun.snapTrainingExecution.outcome,
          responseMessage.metadata,
        ),
      });
    } catch {
      console.warn("[snap-training] Terminal observation unavailable");
    }
  }

  try {
    const { collectTaskToolUsageEvents, sumLanguageModelUsage } =
      await import("@entry-agents/agent");
    const { recordUsage } = await import("@/lib/db/usage");
    const attribution = workflowRun
      ? {
          sessionId: workflowRun.sessionId,
          chatId: workflowRun.chatId,
          workflowRunId: workflowRun.workflowRunId,
        }
      : undefined;

    if (workflowRun) {
      try {
        const { recordWorkflowRun } = await import("@/lib/db/workflow-runs");
        await recordWorkflowRun({
          id: workflowRun.workflowRunId,
          chatId: workflowRun.chatId,
          sessionId: workflowRun.sessionId,
          userId,
          modelId,
          status: workflowRun.status,
          startedAt: workflowRun.startedAt,
          finishedAt: workflowRun.finishedAt,
          totalDurationMs: workflowRun.totalDurationMs,
          stepTimings: workflowRun.stepTimings,
          errorMessage: workflowRun.errorMessage,
        });
      } catch (error) {
        console.error("[workflow] Failed to record workflow run:", error);
      }
    }

    const baselineSubagentUsageEvents = previousResponseMessage
      ? collectTaskToolUsageEvents(previousResponseMessage)
      : [];
    const subagentUsageEvents = filterNewTaskUsageEvents(
      collectTaskToolUsageEvents(responseMessage),
      baselineSubagentUsageEvents,
    );
    // An empty provider failure has no billable events to price. The run
    // record above is still persisted, without another gateway request
    // while the same gateway/model may be unavailable.
    if ((!totalUsage || !modelId) && subagentUsageEvents.length === 0) return;

    // Pricing and SDK helpers stay within the durable workflow step boundary.
    const [
      { getMainStepCostReceipt },
      { extractCacheWriteDetails },
      { estimateModelUsageCost },
    ] = await Promise.all([
      import("@/lib/usage/main-step-cost-receipts"),
      import("@entry-agents/agent/cache-write-lifetimes"),
      import("@/lib/models"),
    ]);

    /** Legacy or task-level estimates are not ledger debits. Retain a known
     * single receipt's TTL breakdown, and never re-tier multiple separate tasks
     * as one huge prompt simply because their model IDs match. */
    const estimateUsageReceipt = (
      usage: LanguageModelUsage,
      cost: AvailableModelCost | undefined,
    ): number | null => {
      const tokens = usageEventTokensFor(usage);
      return (
        estimateModelUsageCost(
          {
            ...tokens,
            cacheWriteInputTokens: tokens.cacheWriteInputTokens ?? undefined,
            cacheWriteDetails: extractCacheWriteDetails(
              usage,
              undefined,
              tokens.cacheWriteInputTokens ?? 0,
            ),
          },
          cost,
        ) ?? null
      );
    };

    // Prefer the cost estimates actually recorded at each new main model
    // step. They remain pre-deal estimates (not user-credit ledger entries).
    const rawMainReceipt =
      totalUsage && modelId
        ? getMainStepCostReceipt({
            modelId,
            totalUsage,
            response: responseMessage,
            previousResponse: previousResponseMessage,
          })
        : undefined;
    // Modern attributed workflow executions are expected to have step
    // receipts. A missing breakdown is not a license to reprice the whole
    // aggregate; only legacy callers without workflow attribution use it.
    const mainReceipt =
      workflowRun && rawMainReceipt?.kind === "legacy"
        ? { kind: "incomplete" as const }
        : rawMainReceipt;
    // Only legacy main estimates and task-level estimates need today's
    // unfiltered catalog. Failure to fetch it must not discard usage or
    // already recorded per-step prices.
    const billingCatalog =
      mainReceipt?.kind === "legacy" || subagentUsageEvents.length > 0
        ? await import("@/lib/models-with-context")
            .then(({ fetchModelCostCatalog }) => fetchModelCostCatalog())
            .catch(() => [])
        : [];

    // Record main agent usage (analytics only -- billing already
    // happened in real time during the stream, see comment above).
    if (totalUsage && modelId) {
      const mainUsage = usageEventTokensFor(totalUsage);
      await recordUsage(userId, {
        source: "web",
        agentType: "main",
        model: modelId,
        messages: [responseMessage],
        attribution,
        usage: {
          ...mainUsage,
          costUsd:
            mainReceipt?.kind === "matched"
              ? mainReceipt.costUsd
              : mainReceipt?.kind === "legacy"
                ? estimateUsageReceipt(
                    totalUsage,
                    billingCatalog.find((m) => m.id === modelId)?.cost,
                  )
                : null,
        },
      });
    }

    // Record subagent usage (aggregated by model for analytics; billing
    // already happened in real time per subagent step in runAgentStep).
    if (subagentUsageEvents.length > 0) {
      const subagentUsageByModel = new Map<string, UsageByModel>();

      for (const event of subagentUsageEvents) {
        const eventModelId = event.modelId ?? modelId;
        if (!eventModelId) {
          continue;
        }

        const eventEstimate = estimateUsageReceipt(
          event.usage,
          billingCatalog.find((m) => m.id === eventModelId)?.cost,
        );
        const existing = subagentUsageByModel.get(eventModelId);
        if (!existing) {
          subagentUsageByModel.set(eventModelId, {
            usage: event.usage,
            toolCallCount: 1,
            estimatedCostUsd: eventEstimate,
          });
          continue;
        }

        const combinedUsage = sumLanguageModelUsage(
          existing.usage,
          event.usage,
        );
        if (!combinedUsage) {
          continue;
        }

        subagentUsageByModel.set(eventModelId, {
          usage: combinedUsage,
          toolCallCount: existing.toolCallCount + 1,
          estimatedCostUsd:
            existing.estimatedCostUsd === null || eventEstimate === null
              ? null
              : existing.estimatedCostUsd + eventEstimate,
        });
      }

      for (const [eventModelId, modelUsage] of subagentUsageByModel) {
        const subagentUsage = usageEventTokensFor(modelUsage.usage);
        await recordUsage(userId, {
          source: "web",
          agentType: "subagent",
          model: eventModelId,
          messages: [],
          attribution,
          usage: {
            ...subagentUsage,
            costUsd: modelUsage.estimatedCostUsd,
          },
          toolCallCount: modelUsage.toolCallCount,
        });
      }
    }
  } catch (error) {
    console.error("[workflow] Failed to record usage:", error);
  }
}

export async function backupSessionWorkspaceStep(
  sessionId: string,
  sandboxState: SandboxState,
): Promise<boolean> {
  "use step";
  try {
    if (sandboxState.type === "boxd") {
      const { checkpointBoxdWorkspace } =
        await import("@/lib/sandbox/workspace-autosave");
      return (await checkpointBoxdWorkspace(sessionId)) === "saved";
    }

    const [
      { connectSandbox },
      { getSessionById, updateSession },
      { saveSandboxWorkspaceToR2 },
    ] = await Promise.all([
      import("@entry-agents/sandbox"),
      import("@/lib/db/sessions"),
      import("@/lib/sandbox/r2-sandbox-io"),
    ]);
    const session = await getSessionById(sessionId);
    if (!session) return false;
    const sandbox: Sandbox = await connectSandbox(sandboxState, {
      createIfMissing: false,
      resume: false,
    });
    const archived = await saveSandboxWorkspaceToR2({
      sandbox,
      userId: session.userId,
      sessionId,
      projectId: session.projectId,
    });
    if (archived?.snapshotUrl) {
      await updateSession(sessionId, {
        snapshotUrl: archived.snapshotUrl,
        snapshotCreatedAt: new Date(),
        snapshotSizeBytes: archived.bytes,
      });
      return true;
    }
    return false;
  } catch (backupErr) {
    console.warn(
      `[workflow] R2 workspace backup failed for session ${sessionId}:`,
      backupErr,
    );
    return false;
  }
}

export async function refreshDiffCache(
  sessionId: string,
  sandboxState: SandboxState,
): Promise<void> {
  "use step";
  try {
    const { connectSandbox } = await import("@entry-agents/sandbox");
    const { computeAndCacheDiff } = await import("@/lib/diff/compute-diff");
    const sandbox: Sandbox = await connectSandbox(sandboxState, {
      createIfMissing: false,
      resume: false,
    });
    try {
      await computeAndCacheDiff({ sandbox, sessionId });
    } catch (diffErr) {
      console.error("[workflow] Failed to refresh diff cache:", diffErr);
    }

    // Best-effort post-turn R2 backup so workspace files survive unexpected VM
    // restarts or evictions even before idle hibernation runs.
    try {
      if (sandboxState.type === "boxd") {
        const { checkpointBoxdWorkspace } =
          await import("@/lib/sandbox/workspace-autosave");
        await checkpointBoxdWorkspace(sessionId);
        return;
      }
      const [{ getSessionById, updateSession }, { saveSandboxWorkspaceToR2 }] =
        await Promise.all([
          import("@/lib/db/sessions"),
          import("@/lib/sandbox/r2-sandbox-io"),
        ]);
      const session = await getSessionById(sessionId);
      if (session) {
        const archived = await saveSandboxWorkspaceToR2({
          sandbox,
          userId: session.userId,
          sessionId,
          projectId: session.projectId,
        });
        if (archived?.snapshotUrl) {
          await updateSession(sessionId, {
            snapshotUrl: archived.snapshotUrl,
            snapshotCreatedAt: new Date(),
            snapshotSizeBytes: archived.bytes,
          });
        }
      }
    } catch (backupErr) {
      console.warn(
        `[workflow] Post-turn R2 workspace backup failed for session ${sessionId}:`,
        backupErr,
      );
    }
  } catch (error) {
    console.error(
      "[workflow] Failed to connect sandbox for post-turn sync:",
      error,
    );
  }
}

export async function closeStream(
  writable: WritableStream<UIMessageChunk>,
): Promise<void> {
  "use step";
  await writable.close();
}

export async function sendFinish(
  writable: WritableStream<UIMessageChunk>,
): Promise<void> {
  "use step";
  const writer = writable.getWriter();
  try {
    await writer.write({ type: "finish", finishReason: "stop" });
  } finally {
    writer.releaseLock();
  }
}

export async function hasAutoCommitChangesStep(params: {
  sandboxState: SandboxState;
}): Promise<boolean> {
  "use step";
  try {
    const { connectSandbox } = await import("@entry-agents/sandbox");
    const sandbox: Sandbox = await connectSandbox(params.sandboxState, {
      createIfMissing: false,
      resume: false,
    });
    const statusResult = await sandbox.exec(
      "git status --porcelain",
      sandbox.workingDirectory,
      10000,
    );

    if (!statusResult.success) {
      return true;
    }

    return statusResult.stdout.trim().length > 0;
  } catch (error) {
    console.error("[workflow] Failed to preflight auto-commit changes:", error);
    return true;
  }
}

export async function runAutoCommitStep(params: {
  userId: string;
  sessionId: string;
  sessionTitle: string;
  repoOwner: string;
  repoName: string;
  sandboxState: SandboxState;
}): Promise<AutoCommitResult> {
  "use step";
  try {
    const { connectSandbox } = await import("@entry-agents/sandbox");
    const { performAutoCommit } = await import("@/lib/chat/auto-commit-direct");
    const sandbox = await connectSandbox(params.sandboxState, {
      createIfMissing: false,
      resume: false,
    });
    const result = await performAutoCommit({
      sandbox,
      userId: params.userId,
      sessionId: params.sessionId,
      sessionTitle: params.sessionTitle,
      repoOwner: params.repoOwner,
      repoName: params.repoName,
    });
    return withoutUndefined(result);
  } catch (error) {
    console.error("[workflow] Auto-commit failed:", error);
    return {
      committed: false,
      pushed: false,
      error: error instanceof Error ? error.message : "Auto-commit failed",
    };
  }
}

export async function runAutoCreatePrStep(params: {
  userId: string;
  sessionId: string;
  sessionTitle: string;
  repoOwner: string;
  repoName: string;
  sandboxState: SandboxState;
}): Promise<AutoCreatePrResult> {
  "use step";
  try {
    const { connectSandbox } = await import("@entry-agents/sandbox");
    const { performAutoCreatePr } = await import("@/lib/chat/auto-pr-direct");
    const sandbox = await connectSandbox(params.sandboxState, {
      createIfMissing: false,
      resume: false,
    });
    const result = await performAutoCreatePr({
      sandbox,
      userId: params.userId,
      sessionId: params.sessionId,
      sessionTitle: params.sessionTitle,
      repoOwner: params.repoOwner,
      repoName: params.repoName,
    });

    if (result.error) {
      console.warn("[workflow] Auto-PR failed:", result.error);
    }

    return withoutUndefined(result);
  } catch (error) {
    console.error("[workflow] Auto-PR failed:", error);
    return {
      created: false,
      pushed: false,
      syncedExisting: false,
      skipped: false,
      error: error instanceof Error ? error.message : "Auto-PR failed",
    } as AutoCreatePrResult;
  }
}

export interface DequeuedUserPrompt {
  message: WebAgentUIMessage;
  modelId?: string | null;
  reasoningEffort?: string | null;
  rawItem?: unknown;
}

export interface StartNextQueuedWorkflowParams {
  chatId: string;
  sessionId: string;
  userId: string;
  requestUrl: string;
  authSession: Pick<AuthSession, "authProvider" | "user"> | null;
  maxSteps?: number;
  teamRoleModels?: Record<string, string>;
  autoCommitEnabled?: boolean;
  autoCreatePrEnabled?: boolean;
  /**
   * Allow starting a queued turn even when the previous turn ended as
   * `"cancelled"` (used when the user explicitly posts a new prompt via
   * `POST /api/chat/[chatId]/queue`). Automated end-of-turn chaining leaves
   * this `false` so pressing Stop halts the remaining queue.
   */
  allowFromCancelled?: boolean;
  /**
   * When true, rethrow transient start/DB errors after restoring the popped
   * prompt so the Workflow SDK retries `startNextQueuedWorkflowStep` instead
   * of stranding the remaining queue.
   */
  rethrowOnStartError?: boolean;
}

export function normalizeStoredChatMessage(row: {
  id: string;
  role: string;
  parts: unknown;
  metadata?: unknown;
}): WebAgentUIMessage {
  const raw = row.parts as unknown;
  const fallbackMetadata =
    (row.metadata as WebAgentUIMessage["metadata"]) ?? undefined;
  if (Array.isArray(raw)) {
    return {
      id: row.id,
      role: row.role as WebAgentUIMessage["role"],
      parts: raw,
      ...(fallbackMetadata !== undefined ? { metadata: fallbackMetadata } : {}),
    } as WebAgentUIMessage;
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    return {
      ...obj,
      id: typeof obj.id === "string" ? obj.id : row.id,
      role: (typeof obj.role === "string"
        ? obj.role
        : row.role) as WebAgentUIMessage["role"],
      parts: Array.isArray(obj.parts) ? obj.parts : [],
      metadata:
        (obj.metadata as WebAgentUIMessage["metadata"]) ?? fallbackMetadata,
    } as WebAgentUIMessage;
  }
  return {
    id: row.id,
    role: row.role as WebAgentUIMessage["role"],
    parts: [],
    ...(fallbackMetadata !== undefined ? { metadata: fallbackMetadata } : {}),
  } as WebAgentUIMessage;
}

type QueuedPromptAdmission = {
  dequeued: DequeuedUserPrompt | null;
  blockedReason?: string;
  stagedMaterializationReceipt?: import("@/lib/db/queued-materialization-v2").QueueMaterializationReceiptV2;
};

/** Admission, exact user-message persistence and queue consumption commit
 * together. A managed feature's billed owner row stays locked until commit;
 * unavailable billing or a denied plan never mutates the queue. */
export async function dequeueQueuedPromptWithAdmission(
  chatId: string,
  inputExpected?: {
    sessionId: string;
    userId: string;
    kind: string;
    allowFromCancelled?: boolean;
    /** Explicit staged source/fixture only, never supplied by runtime callers. */
    stagedMaterializationV2?: import("@/lib/db/queued-materialization-v2").StagedQueueMaterializationV2;
  },
): Promise<QueuedPromptAdmission> {
  // The admission scope and fixture witness must not change while dynamic
  // imports or transaction locks are pending.
  const expected = inputExpected && {
    ...inputExpected,
    ...(inputExpected.stagedMaterializationV2
      ? {
          stagedMaterializationV2: { ...inputExpected.stagedMaterializationV2 },
        }
      : {}),
  };
  const stagedV2 = expected?.stagedMaterializationV2;
  let verifyingBilling = false;
  const unavailable =
    "Plan verification is temporarily unavailable. Try again shortly.";
  try {
    const { and, eq } = await import("drizzle-orm");
    const { db } = await import("@/lib/db/client");
    const { chats, chatMessages, sessions, users } =
      await import("@/lib/db/schema");
    const { evaluateManagedFeatureAccess, managedFeatureForSessionKind } =
      await import("@/lib/billing/managed-feature-access");

    // The journal is Node-only and pilot-only. Load it before the transaction
    // (nothing changes for flag-off callers or existing pinned workflows).
    const journal = process.env.ENTRY_CONTINUITY_SHADOW_USER_ID
      ? await import("@/lib/db/continuity-journal")
      : undefined;
    const pilotUserId = journal?.continuityPilotUserId();
    const popped = await db.transaction(async (tx) => {
      // Match the repository's user -> session/chat lock ordering (not
      // chat -> user, which would deadlock session deletion/provisioning).
      // Legacy callers without the owned-session snapshot discover it first.
      const candidate = expected
        ? {
            sessionId: expected.sessionId,
            ownerId: expected.userId,
            kind: expected.kind,
          }
        : (
            await tx
              .select({
                sessionId: sessions.id,
                ownerId: sessions.userId,
                kind: sessions.kind,
              })
              .from(chats)
              .innerJoin(sessions, eq(sessions.id, chats.sessionId))
              .where(eq(chats.id, chatId))
              .limit(1)
          )[0];
      if (!candidate) return { dequeued: null };
      if (stagedV2) {
        if (candidate.kind !== "interactive")
          throw new Error("Queue materialization V2 is not eligible");
        // Match the existing ingress foundation: owner SHARE, session SHARE,
        // chat UPDATE before reading the exact enrollment/attempt state.
        const [owner] = await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, candidate.ownerId))
          .for("share");
        if (!owner) throw new Error("Queue materialization V2 is not eligible");
      }
      const feature = managedFeatureForSessionKind(candidate.kind);
      if (feature) {
        verifyingBilling = true;
        // Lock the authoritative owner row before chat lock so a downgrade,
        // renewal, or admin change cannot cross the durable dequeue commit.
        const [billing] = await tx
          .select({
            plan: users.plan,
            billingCycleAnchor: users.billingCycleAnchor,
            isAdmin: users.isAdmin,
          })
          .from(users)
          .where(eq(users.id, candidate.ownerId))
          .limit(1)
          .for("share");
        verifyingBilling = false;
        if (!billing) return { dequeued: null, blockedReason: unavailable };
        const access = evaluateManagedFeatureAccess({
          feature,
          plan: billing.plan,
          billingCycleAnchor: billing.billingCycleAnchor,
          isAdmin: billing.isAdmin,
        });
        if (!access.allowed)
          return { dequeued: null, blockedReason: access.reason };
      }

      const [ownedSession] = await tx
        .select({ id: sessions.id })
        .from(sessions)
        .where(
          and(
            eq(sessions.id, candidate.sessionId),
            eq(sessions.userId, candidate.ownerId),
          ),
        )
        .for("share");
      if (!ownedSession) return { dequeued: null };

      // Preserve managed billing's user SHARE first, then session SHARE,
      // then the existing chat lock. Never lock session after chat.
      const shadowScope =
        journal && pilotUserId && candidate.ownerId === pilotUserId
          ? await journal.lockContinuityPilotSession(tx, chatId, pilotUserId)
          : undefined;
      if (
        journal &&
        pilotUserId === candidate.ownerId &&
        (!shadowScope ||
          shadowScope.sessionId !== candidate.sessionId ||
          shadowScope.tenantId !== candidate.ownerId)
      )
        return { dequeued: null };

      // Row lock across read+pop+write: concurrent queue POSTs/DELETEs (and
      // other dequeue steps) take the same lock, so a prompt enqueued while
      // this step runs cannot be lost or double-executed.
      const rows = await tx
        .select({
          queuedPrompts: chats.queuedPrompts,
          activeStreamId: chats.activeStreamId,
          status: chats.status,
          sessionId: sessions.id,
          sessionStatus: sessions.status,
          ownerId: sessions.userId,
          kind: sessions.kind,
          readOnlyGithub: sessions.readOnlyGithub,
        })
        .from(chats)
        .innerJoin(sessions, eq(sessions.id, chats.sessionId))
        .where(eq(chats.id, chatId))
        .limit(1)
        .for("update", { of: chats });

      const row = rows[0];
      if (
        !row ||
        row.sessionId !== candidate.sessionId ||
        row.ownerId !== candidate.ownerId ||
        row.kind !== candidate.kind ||
        row.sessionStatus === "archived" ||
        row.kind === "pr_review" ||
        row.readOnlyGithub ||
        (expected &&
          (row.activeStreamId !== null ||
            (!expected.allowFromCancelled && row.status === "cancelled")))
      ) {
        return { dequeued: null };
      }
      if (stagedV2 && !["idle", "completed", "failed"].includes(row.status))
        throw new Error("Queue materialization V2 is not eligible");
      const rawQueue = row.queuedPrompts;
      if (!Array.isArray(rawQueue) || rawQueue.length === 0)
        return { dequeued: null };

      const [first, ...rest] = rawQueue as Array<{
        id?: unknown;
        text?: unknown;
        payload?: unknown;
        modelId?: unknown;
        reasoningEffort?: unknown;
      }>;

      if (
        !first ||
        typeof first !== "object" ||
        typeof first.id !== "string" ||
        typeof first.text !== "string"
      ) {
        return { dequeued: null };
      }

      const payload =
        first.payload && typeof first.payload === "object"
          ? (first.payload as {
              text?: unknown;
              files?: unknown;
              parts?: unknown;
            })
          : null;

      let parts: WebAgentUIMessage["parts"] = [];
      if (payload && Array.isArray(payload.parts)) {
        parts = payload.parts as WebAgentUIMessage["parts"];
      } else {
        const text =
          payload && typeof payload.text === "string"
            ? payload.text
            : first.text;
        if (text.trim()) {
          parts.push({ type: "text", text });
        }
        if (payload && Array.isArray(payload.files)) {
          for (const filePart of payload.files) {
            if (filePart && typeof filePart === "object") {
              parts.push(filePart as WebAgentUIMessage["parts"][number]);
            }
          }
        }
      }

      if (parts.length === 0 && first.text.trim()) {
        parts = [{ type: "text", text: first.text }];
      }

      if (parts.length === 0) {
        return { dequeued: null };
      }

      const userMessage: WebAgentUIMessage = {
        id: first.id,
        role: "user",
        parts,
      };

      const queuedModelId =
        typeof first.modelId === "string" && first.modelId
          ? first.modelId
          : null;
      const queuedReasoningEffort =
        typeof first.reasoningEffort === "string" && first.reasoningEffort
          ? first.reasoningEffort
          : null;
      const {
        prepareQueuedUserBody,
        queuedUserBodyMetadata,
        existingQueuedUserBodyMatches,
      } = await import("@/lib/chat/queued-user-body");
      const prepared = prepareQueuedUserBody(
        { userId: candidate.ownerId, sessionId: candidate.sessionId, chatId },
        userMessage,
        queuedModelId,
        queuedReasoningEffort,
      );

      const v2 = stagedV2
        ? await import("@/lib/db/queued-materialization-v2")
        : undefined;
      const v2Scope = stagedV2
        ? {
            chatId,
            userId: candidate.ownerId,
            sessionId: candidate.sessionId,
            ownershipEpoch: stagedV2.ownershipEpoch,
          }
        : undefined;
      const commitV2 =
        v2 && v2Scope && stagedV2
          ? await v2.reserveQueueMaterializationV2(
              tx,
              v2Scope,
              stagedV2,
              prepared,
              rest.length,
            )
          : undefined;

      // The queued item is not consumed until its exact user-message row
      // is durable. Both writes commit (or roll back) in this transaction.
      const [inserted] = await tx
        .insert(chatMessages)
        .values({
          id: userMessage.id,
          chatId,
          role: "user",
          parts: prepared.body.sanitized,
          metadata: queuedUserBodyMetadata(prepared),
        })
        .onConflictDoNothing({ target: chatMessages.id })
        .returning({ id: chatMessages.id });
      if (!inserted) {
        if (stagedV2)
          throw new Error("Queue materialization V2 requires first insertion");
        const [existing] = await tx
          .select({
            id: chatMessages.id,
            role: chatMessages.role,
            parts: chatMessages.parts,
            metadata: chatMessages.metadata,
          })
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.id, userMessage.id),
              eq(chatMessages.chatId, chatId),
              eq(chatMessages.role, "user"),
            ),
          )
          // Legacy transcript deletes may lock messages before the chat.
          // A contended message row must roll back instead of deadlocking.
          .for("share", { noWait: true })
          .limit(1);
        if (!existing || !existingQueuedUserBodyMatches(existing, prepared))
          throw new Error("Queued user message ID/body conflict");
      }
      const removeHead = tx
        .update(chats)
        .set({
          queuedPrompts: rest.length > 0 ? rest : null,
          updatedAt: new Date(),
        })
        .where(eq(chats.id, chatId));
      // All paths must prove the exact head was removed before acknowledging
      // materialization. A skipped UPDATE must roll back the saved row too.
      const [updated] = await removeHead.returning({ id: chats.id });
      if (!updated) throw new Error("Queued prompt removal was not applied");
      const stagedMaterializationReceipt =
        commitV2 && inserted ? await commitV2() : undefined;
      if (
        !stagedV2 &&
        inserted &&
        shadowScope &&
        journal &&
        journal.isBoundedContinuityId(userMessage.id)
      ) {
        // A first insertion is the only materialization fact. Launch-failure
        // restoration may dequeue this same ID again, but its existing user
        // row is not a second materialization. Any journal error rolls back
        // the confirmed head removal and saved message together.
        await journal.appendQueuedPromptMaterialization(tx, {
          chatId,
          tenantId: shadowScope.tenantId,
          userMessageId: inserted.id,
          queueAfterCount: rest.length,
        });
      }

      return {
        ...(stagedMaterializationReceipt
          ? { stagedMaterializationReceipt }
          : {}),
        dequeued: withoutUndefined({
          message: userMessage,
          rawItem: first,
          ...(queuedModelId ? { modelId: queuedModelId } : {}),
          ...(queuedReasoningEffort
            ? { reasoningEffort: queuedReasoningEffort }
            : {}),
        }),
      };
    });

    return withoutUndefined(popped);
  } catch (error) {
    if (verifyingBilling) return { dequeued: null, blockedReason: unavailable };
    console.error("[workflow] Failed to dequeue next queued prompt:", error);
    throw error;
  }
}

// Preserve the original durable step return shape for replaying callers.
export async function dequeueNextQueuedUserMessageInternal(
  chatId: string,
): Promise<DequeuedUserPrompt | null> {
  "use step";
  const result = await dequeueQueuedPromptWithAdmission(chatId);
  return result.dequeued;
}

export async function dequeueNextQueuedUserMessageStep(
  chatId: string,
): Promise<DequeuedUserPrompt | null> {
  "use step";

  return dequeueNextQueuedUserMessageInternal(chatId);
}

/**
 * Starts the next queued prompt as its own independent durable `runAgentWorkflow`
 * run so each queued prompt receives a fresh step budget, fresh 1-hour turn
 * timeout, isolated workflow event history, and full per-turn finalization
 * (auto-commit / auto-PR / final assistant persist).
 */
async function restoreQueuedPromptToFront(
  chatId: string,
  rawItem: unknown,
): Promise<void> {
  if (rawItem === undefined) return;
  const rawId =
    rawItem &&
    typeof rawItem === "object" &&
    "id" in rawItem &&
    typeof (rawItem as { id?: unknown }).id === "string"
      ? (rawItem as { id: string }).id
      : null;

  const { eq } = await import("drizzle-orm");
  const { db } = await import("@/lib/db/client");
  const { chats } = await import("@/lib/db/schema");
  await db.transaction(async (tx) => {
    const rows = await tx
      .select({ queuedPrompts: chats.queuedPrompts })
      .from(chats)
      .where(eq(chats.id, chatId))
      .limit(1)
      .for("update");
    const current = Array.isArray(rows[0]?.queuedPrompts)
      ? (rows[0].queuedPrompts as unknown[])
      : [];
    const alreadyPresent =
      rawId !== null &&
      current.some(
        (item) =>
          item &&
          typeof item === "object" &&
          "id" in item &&
          (item as { id?: unknown }).id === rawId,
      );
    if (alreadyPresent) return;
    await tx
      .update(chats)
      .set({ queuedPrompts: [rawItem, ...current] })
      .where(eq(chats.id, chatId));
  });
}

type StartNextQueuedWorkflowResult = {
  started: boolean;
  runId?: string;
  blockedReason?: string;
};

export async function startNextQueuedWorkflowInternal(
  params: StartNextQueuedWorkflowParams,
): Promise<StartNextQueuedWorkflowResult> {
  "use step";

  try {
    const {
      claimChatActiveStreamId,
      getChatById,
      getChatMessages,
      getSessionById,
      setChatRunStatus,
    } = await import("@/lib/db/sessions");
    const chat = await getChatById(params.chatId);
    if (
      !chat ||
      chat.sessionId !== params.sessionId ||
      (!params.allowFromCancelled && chat.status === "cancelled") ||
      chat.activeStreamId !== null
    ) {
      return { started: false };
    }

    const session = await getSessionById(params.sessionId);
    if (
      !session ||
      session.userId !== params.userId ||
      session.status === "archived" ||
      session.kind === "pr_review" ||
      session.readOnlyGithub
    ) {
      return { started: false };
    }
    const { managedFeatureForSessionKind } =
      await import("@/lib/billing/managed-feature-access");
    const feature = managedFeatureForSessionKind(session.kind);
    if (feature) {
      const { getUserManagedFeatureAccess } =
        await import("@/lib/billing/managed-feature-access-server");
      const access = await getUserManagedFeatureAccess(params.userId, feature);
      if (!access.allowed)
        return { started: false, blockedReason: access.reason };
    }
    const { resolveFollowUpConstraints } =
      await import("@/lib/chat/follow-up-constraints");
    const followUpConstraints = await resolveFollowUpConstraints(
      session,
      params.chatId,
    );

    const admission = await dequeueQueuedPromptWithAdmission(params.chatId, {
      sessionId: params.sessionId,
      userId: params.userId,
      kind: session.kind,
      allowFromCancelled: params.allowFromCancelled,
    });
    const dequeued = admission.dequeued;
    if (!dequeued) {
      return {
        started: false,
        ...(admission.blockedReason
          ? { blockedReason: admission.blockedReason }
          : {}),
      };
    }

    await setChatRunStatus(params.chatId, "queued", {
      onlyIfActiveStreamId: null,
    }).catch(() => {});

    let startedRunId: string | undefined;
    try {
      const storedRows = await getChatMessages(params.chatId);
      const messages = storedRows.map((row) => normalizeStoredChatMessage(row));
      if (!messages.some((m) => m.id === dequeued.message.id)) {
        messages.push(dequeued.message);
      }

      const { generateId } = await import("ai");
      const { startChatQueuedTurn } =
        await import("@/lib/release-admission/start");
      const { getRun } = await import("workflow/api");
      const { runAgentWorkflow } = await import("./chat");

      // Managed eligibility was admitted atomically with the saved user
      // message. A later plan change is handled by the workflow's fresh
      // inference gate, which preserves that message and emits its notice.
      const nextRun = await startChatQueuedTurn(
        runAgentWorkflow,
        [
          {
            messages,
            chatId: params.chatId,
            sessionId: params.sessionId,
            userId: params.userId,
            requestUrl: params.requestUrl,
            authSession: params.authSession,
            assistantId: generateId(),
            inputMessagesPersisted: true,
            ...followUpConstraints,
            ...(params.maxSteps !== undefined
              ? { maxSteps: params.maxSteps }
              : {}),
            ...(params.teamRoleModels &&
            Object.keys(params.teamRoleModels).length > 0
              ? { teamRoleModels: params.teamRoleModels }
              : {}),
            ...(params.autoCommitEnabled !== undefined
              ? { autoCommitEnabled: params.autoCommitEnabled }
              : {}),
            ...(params.autoCreatePrEnabled !== undefined
              ? { autoCreatePrEnabled: params.autoCreatePrEnabled }
              : {}),
            ...(dequeued.modelId !== undefined
              ? { overrideModelId: dequeued.modelId }
              : {}),
            ...(dequeued.reasoningEffort !== undefined
              ? { overrideReasoningEffort: dequeued.reasoningEffort }
              : {}),
          },
        ],
        {
          attributes: {
            chatId: params.chatId,
            sessionId: params.sessionId,
            userId: params.userId,
          },
        },
      );

      startedRunId = nextRun.runId;

      const claimed = await claimChatActiveStreamId(
        params.chatId,
        nextRun.runId,
      );
      if (!claimed) {
        await restoreQueuedPromptToFront(params.chatId, dequeued.rawItem);
        try {
          await getRun(nextRun.runId).cancel();
        } catch {
          // Best-effort cleanup.
        }
        return { started: false };
      }

      return { started: true, runId: nextRun.runId };
    } catch (error) {
      if (startedRunId) {
        try {
          const { getRun } = await import("workflow/api");
          await getRun(startedRunId).cancel();
        } catch {
          // Best-effort cleanup so an unclaimed run cannot execute twice on retry.
        }
      }
      // Restore on workflow launch failure (not entitlement denial). If
      // even this fails, the exact user message is already durable; report
      // that instead of silently pretending its queue item was restored.
      let restoreFailed = false;
      try {
        await restoreQueuedPromptToFront(params.chatId, dequeued.rawItem);
      } catch (restoreError) {
        restoreFailed = true;
        console.error(
          "[workflow] Could not restore saved prompt to queue:",
          restoreError,
        );
      }
      await setChatRunStatus(
        params.chatId,
        restoreFailed || !params.rethrowOnStartError ? "failed" : "completed",
        {
          onlyIfActiveStreamId: null,
        },
      ).catch(() => {});
      console.error(
        `[workflow] Failed to start next queued workflow for chat ${params.chatId}:`,
        error,
      );
      if (restoreFailed) {
        return {
          started: false,
          blockedReason:
            "Your prompt is saved in the chat. Automatic queue retry could not be confirmed; reopen the chat to retry.",
        };
      }
      if (params.rethrowOnStartError) {
        throw error;
      }
      return { started: false };
    }
  } catch (error) {
    console.error("[workflow] startNextQueuedWorkflowInternal error:", error);
    if (params.rethrowOnStartError) {
      throw error;
    }
    return { started: false };
  }
}

export async function startNextQueuedWorkflowStep(
  params: StartNextQueuedWorkflowParams,
): Promise<StartNextQueuedWorkflowResult> {
  "use step";

  return startNextQueuedWorkflowInternal({
    ...params,
    rethrowOnStartError: true,
  });
}

export async function getUnreadInboxCountStep(
  chatId: string,
): Promise<{ unreadCount: number }> {
  "use step";
  try {
    const { getUnreadInboxMessages } = await import("@/lib/db/inbox");
    const unread = await getUnreadInboxMessages(chatId);
    return { unreadCount: unread.length };
  } catch (error) {
    console.error("[workflow] Failed to check steering inbox:", error);
    return { unreadCount: 0 };
  }
}

export async function consumeUnreadInboxMessagesStep(chatId: string): Promise<{
  messages: Array<{ id: string; content: string; createdAt: string }>;
}> {
  "use step";
  try {
    const { getUnreadInboxMessages, markInboxMessagesRead } =
      await import("@/lib/db/inbox");
    const unread = await getUnreadInboxMessages(chatId);
    if (unread.length === 0) {
      return { messages: [] };
    }
    await markInboxMessagesRead(
      chatId,
      unread.map((m) => m.id),
    );
    return {
      messages: unread.map((m) => ({
        id: m.id,
        content: m.content,
        createdAt: m.createdAt.toISOString(),
      })),
    };
  } catch (error) {
    console.error("[workflow] Failed to consume steering inbox:", error);
    return { messages: [] };
  }
}

export async function runPostTurnPluginsStep(params: {
  userId: string;
  sessionId: string;
  chatId: string;
  workflowRunId: string;
  status: WorkflowRunStatus;
}): Promise<void> {
  "use step";
  try {
    const { getEnabledPluginsForExecution, recordUserPluginsTriggered } =
      await import("@/lib/db/plugins");
    const enabledPlugins = await getEnabledPluginsForExecution(params.userId);
    const idleSlugs = enabledPlugins
      .filter((plugin) => plugin.manifest.hooks.includes("session.idle"))
      .map((plugin) => plugin.slug);

    if (idleSlugs.length > 0) {
      await recordUserPluginsTriggered(params.userId, idleSlugs);
    }
  } catch (error) {
    console.error("[workflow] Failed to run post-turn plugins step:", error);
  }
}

/**
 * Loads the latest persisted chat messages from Postgres for a continuation
 * workflow segment so multi-hour runs don't serialize giant message arrays
 * into the new workflow's start payload.
 */
export async function loadContinuationMessagesStep(
  chatId: string,
): Promise<WebAgentUIMessage[]> {
  "use step";

  const { getChatMessages } = await import("@/lib/db/sessions");
  const rows = await getChatMessages(chatId);
  // Preserve the ordered database row identity for policy attribution.
  // Legacy full-message envelopes may contain stale nested id/role values;
  // they cannot replace the authoritative row's identity.
  const messages: WebAgentUIMessage[] = [];
  const noticeFlag = (metadata: unknown): unknown =>
    metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>).isCompactionNotice
      : undefined;
  for (const row of rows) {
    const envelope =
      row.parts && typeof row.parts === "object" && !Array.isArray(row.parts)
        ? (row.parts as Record<string, unknown>)
        : undefined;
    const columnFlag = noticeFlag(row.metadata);
    const envelopeFlag = noticeFlag(envelope?.metadata);
    // Legacy producers stored notices in the full-message envelope, while
    // some rows store metadata in the separate column. Conflicting or
    // malformed flag evidence cannot certify a skipped conversational row.
    if (
      (columnFlag !== undefined && typeof columnFlag !== "boolean") ||
      (envelopeFlag !== undefined && typeof envelopeFlag !== "boolean") ||
      (columnFlag !== undefined &&
        envelopeFlag !== undefined &&
        columnFlag !== envelopeFlag) ||
      ((columnFlag === true || envelopeFlag === true) &&
        (row.role !== "assistant" ||
          (envelope?.id !== undefined && envelope.id !== row.id) ||
          (envelope?.role !== undefined && envelope.role !== row.role)))
    )
      return [];
    const normalized = normalizeStoredChatMessage(row);
    messages.push({
      ...normalized,
      id: row.id,
      role: row.role as WebAgentUIMessage["role"],
      ...(columnFlag === true || envelopeFlag === true
        ? {
            metadata: {
              ...normalized.metadata,
              ...(columnFlag === true
                ? (row.metadata as WebAgentUIMessage["metadata"])
                : {}),
              isCompactionNotice: true,
            },
          }
        : {}),
    });
  }
  return messages;
}

/**
 * Vercel Workflow DevKit `continueAsNew` segment handoff:
 * Persists the in-progress assistant message, starts a fresh `runAgentWorkflow`
 * segment with a 0-event log (preventing MAX_EVENTS_EXCEEDED / REPLAY_TIMEOUT
 * on multi-hour background runs), and atomically hands off `chats.activeStreamId`
 * and the billing turn lease to the new run.
 */
export async function continueAgentWorkflowSegmentStep(params: {
  chatId: string;
  sessionId: string;
  userId: string;
  requestUrl: string;
  authSession: Pick<AuthSession, "authProvider" | "user"> | null;
  currentWorkflowRunId: string;
  continuationOriginUserId?: string;
  continuationOriginPolicy?: import("@/lib/compact/continuation").ContinuationOriginPolicy;
  assistantId: string;
  pendingAssistantResponse: WebAgentUIMessage;
  turnStartedAt: number;
  originTurnStartedAt?: number;
  autoContinueCount?: number;
  nextStepOffset: number;
  maxSteps?: number;
  selectedModelId?: string;
  modelId?: string;
  overrideModelId?: string | null;
  overrideReasoningEffort?: string | null;
  teamRoleModels?: Record<string, string>;
  autoCommitEnabled?: boolean;
  autoCreatePrEnabled?: boolean;
  unattended?: boolean;
  sandboxFreeOnly?: boolean;
  readOnlyGithub?: boolean;
  automationId?: string;
  automationRunId?: string;
  prReviewRunId?: string;
  managedReviewOriginRunId?: string;
  workflowRunId?: string;
  isMentionCustomTask?: boolean;
  maxTurnSpendCents?: number;
  modelCreditTariff?: string;
  billedTurnSpendMicros?: number;
  telemetrySnapshot?: import("./workflow-telemetry-tracker").WorkflowTelemetrySnapshot;
  continuationModelProjection?: ContinuationModelProjection;
}): Promise<{
  continued: boolean;
  nextRunId?: string;
  checkpointUnconfirmed?: true;
  ownershipLost?: true;
  handoffUnconfirmed?: true;
}> {
  "use step";

  const {
    compareAndSetChatActiveStreamId,
    getChatById,
    upsertChatMessageScoped,
    confirmContinuationCheckpointScoped,
  } = await import("@/lib/db/sessions");

  // 1. Persist and independently confirm the exact committed checkpoint.
  // Ordinary mid-step callers remain best effort, but this boundary advances
  // the model step cursor and must not transfer ownership on an ambiguous write.
  const scope = {
    chatId: params.chatId,
    sessionId: params.sessionId,
    userId: params.userId,
    workflowRunId: params.currentWorkflowRunId,
    assistantId: params.assistantId,
  };
  const successorOptions: Parameters<
    typeof import("./chat").runAgentWorkflow
  >[0] = {
    messages: [],
    chatId: params.chatId,
    sessionId: params.sessionId,
    userId: params.userId,
    requestUrl: params.requestUrl,
    authSession: params.authSession,
    assistantId: params.assistantId,
    inputMessagesPersisted: true,
    isContinuationSegment: true,
    ...(params.modelCreditTariff !== undefined
      ? { modelCreditTariff: params.modelCreditTariff }
      : {}),
    ...(params.billedTurnSpendMicros !== undefined
      ? { billedTurnSpendMicros: params.billedTurnSpendMicros }
      : {}),
    previousWorkflowRunId: params.currentWorkflowRunId,
    ...(params.continuationOriginUserId !== undefined
      ? { continuationOriginUserId: params.continuationOriginUserId }
      : {}),
    ...(params.continuationOriginPolicy !== undefined
      ? { continuationOriginPolicy: params.continuationOriginPolicy }
      : {}),
    ...(params.continuationModelProjection
      ? {
          continuationModelProjection: params.continuationModelProjection,
        }
      : {}),
    turnStartedAt: params.turnStartedAt,
    ...(params.originTurnStartedAt !== undefined
      ? { originTurnStartedAt: params.originTurnStartedAt }
      : {}),
    ...(params.autoContinueCount !== undefined
      ? { autoContinueCount: params.autoContinueCount }
      : {}),
    stepOffset: params.nextStepOffset,
    ...(params.maxSteps !== undefined ? { maxSteps: params.maxSteps } : {}),
    ...(params.selectedModelId !== undefined
      ? { selectedModelId: params.selectedModelId }
      : {}),
    ...(params.modelId !== undefined ? { modelId: params.modelId } : {}),
    ...(params.overrideModelId !== undefined
      ? { overrideModelId: params.overrideModelId }
      : {}),
    ...(params.overrideReasoningEffort !== undefined
      ? { overrideReasoningEffort: params.overrideReasoningEffort }
      : {}),
    ...(params.teamRoleModels && Object.keys(params.teamRoleModels).length > 0
      ? { teamRoleModels: params.teamRoleModels }
      : {}),
    ...(params.autoCommitEnabled !== undefined
      ? { autoCommitEnabled: params.autoCommitEnabled }
      : {}),
    ...(params.autoCreatePrEnabled !== undefined
      ? { autoCreatePrEnabled: params.autoCreatePrEnabled }
      : {}),
    ...(params.unattended ? { unattended: true } : {}),
    ...(params.sandboxFreeOnly ? { sandboxFreeOnly: true } : {}),
    ...(params.readOnlyGithub ? { readOnlyGithub: true } : {}),
    ...(params.automationId ? { automationId: params.automationId } : {}),
    ...(params.automationRunId
      ? { automationRunId: params.automationRunId }
      : {}),
    ...(params.prReviewRunId
      ? {
          prReviewRunId: params.prReviewRunId,
          ...(params.managedReviewOriginRunId
            ? {
                managedReviewOriginRunId: params.managedReviewOriginRunId,
              }
            : {}),
        }
      : {}),
    ...(params.isMentionCustomTask ? { isMentionCustomTask: true } : {}),
    ...(params.maxTurnSpendCents !== undefined
      ? { maxTurnSpendCents: params.maxTurnSpendCents }
      : {}),
  };
  const { durableSegmentHandoffEnabled } =
    await import("@/lib/chat/segment-handoff-gate");
  const staged = durableSegmentHandoffEnabled()
    ? await import("@/lib/db/segment-handoff-intent")
    : null;
  const stagedScope = staged
    ? {
        ...scope,
        nextStepOffset: params.nextStepOffset,
        launchDigest: staged.segmentLaunchDigest(successorOptions),
      }
    : null;
  let stagedIntent:
    | import("@/lib/db/segment-handoff-intent").SegmentHandoffIntent
    | undefined;
  // A replay may see that the old stream is already transferred. Resolve
  // the existing exact intent before attempting an older checkpoint write.
  if (staged && stagedScope) {
    try {
      const prior = await staged.readSegmentHandoffIntent(stagedScope);
      if (prior.kind === "existing") {
        const id = await staged.recoverSegmentHandoff(
          stagedScope,
          prior.intent,
        );
        return id
          ? { continued: true, nextRunId: id }
          : { continued: false, handoffUnconfirmed: true };
      }
      if (prior.kind !== "absent")
        return { continued: false, handoffUnconfirmed: true };
    } catch {
      return { continued: false, handoffUnconfirmed: true };
    }
  }
  const sanitized = sanitizeMessageForDatabase(
    dedupeMessageParts(params.pendingAssistantResponse),
  );
  const data = {
    id: sanitized.id,
    chatId: params.chatId,
    role: "assistant" as const,
    parts: sanitized,
    metadata: sanitized.metadata
      ? sanitizePostgresJsonValue(withoutUndefined(sanitized.metadata))
      : undefined,
  };
  try {
    await upsertChatMessageScoped(data, {
      workflowRunId: params.currentWorkflowRunId,
      continuationScope: scope,
    });
  } catch {
    // A write exception may be a committed transaction with a lost ack.
    // No blind write retry and no successor start until exact readback.
  }
  const confirmation = await confirmContinuationCheckpointScoped(
    data,
    scope,
  ).catch(() => "unconfirmed" as const);
  if (confirmation === "ownership_lost") {
    // Keep the established stopped/superseded result. If this run still owns
    // the stream but its expected assistant or tenant scope did not match,
    // stop this run without mutating that assistant or tenant.
    try {
      const latest = await getChatById(params.chatId);
      if (
        !latest ||
        latest.status === "cancelled" ||
        latest.activeStreamId !== params.currentWorkflowRunId
      )
        return { continued: false };
    } catch {
      // Unconfirmed read cannot authorize continued inference or a stale finalization.
    }
    return { continued: false, ownershipLost: true };
  }
  if (confirmation !== "confirmed")
    return { continued: false, checkpointUnconfirmed: true };
  // 2. Verify chat was not cancelled and still belongs to this workflow run.
  const chat = await getChatById(params.chatId);
  if (
    !chat ||
    chat.status === "cancelled" ||
    chat.activeStreamId !== params.currentWorkflowRunId
  ) {
    return { continued: false };
  }
  if (chat.sessionId !== params.sessionId)
    return { continued: false, ownershipLost: true };

  if (staged && stagedScope) {
    try {
      const reserved = await staged.reserveSegmentHandoffIntent(
        stagedScope,
        data,
      );
      if (reserved.kind === "existing") {
        const id = await staged.recoverSegmentHandoff(
          stagedScope,
          reserved.intent,
        );
        return id
          ? { continued: true, nextRunId: id }
          : { continued: false, handoffUnconfirmed: true };
      }
      if (reserved.kind !== "claimed")
        return { continued: false, handoffUnconfirmed: true };
      stagedIntent = reserved.intent;
    } catch {
      // A lost reservation acknowledgement cannot grant first dispatch.
      return { continued: false, handoffUnconfirmed: true };
    }
  }

  // 3. Release this segment's billing turn lease BEFORE starting the next segment
  //    so segment 2's claimUserBillingTurn can never be blocked by segment 1.
  try {
    const { releaseUserBillingTurn } =
      await import("@/lib/billing/credit-ledger");
    await releaseUserBillingTurn(
      params.userId,
      params.currentWorkflowRunId,
    ).catch(() => {});
  } catch {
    // Best-effort lease handoff.
  }

  let startedRunId: string | undefined;
  try {
    const { startChatContinuation } =
      await import("@/lib/release-admission/start");
    const { getRun } = await import("workflow/api");
    const { runAgentWorkflow } = await import("./chat");

    const nextRun = await startChatContinuation(
      runAgentWorkflow,
      [
        {
          ...successorOptions,
          ...(stagedIntent
            ? { segmentHandoffIntentId: stagedIntent.intentId }
            : {}),
        },
      ],
      {
        ...(staged && stagedIntent
          ? { hook: staged.segmentHandoffStartHook(stagedIntent) }
          : {}),
        attributes: {
          chatId: params.chatId,
          sessionId: params.sessionId,
          userId: params.userId,
          previousWorkflowRunId: params.currentWorkflowRunId,
          segmentOffset: String(params.nextStepOffset),
          ...(params.modelId ? { modelId: params.modelId } : {}),
        },
      },
    );

    startedRunId = nextRun.runId;

    if (staged && stagedScope && stagedIntent) {
      const id = await staged.recoverSegmentHandoff(
        stagedScope,
        stagedIntent,
        nextRun.runId,
      );
      if (!id) return { continued: false, handoffUnconfirmed: true };
      if (params.telemetrySnapshot)
        await import("@/lib/db/workflow-telemetry")
          .then(({ recordWorkflowRunTelemetry }) =>
            recordWorkflowRunTelemetry(params.telemetrySnapshot!),
          )
          .catch(() => {});
      return { continued: true, nextRunId: id };
    }

    // 4. Atomically hand off activeStreamId from currentWorkflowRunId -> nextRun.runId.
    //    If segment 2 already started and promoted activeStreamId via claimActiveStream,
    //    the CAS returns false but chat.activeStreamId is already nextRun.runId.
    // A transport/DB error after start is not proof that the swap failed.
    // The successor might already have claimed the chat. Never cancel a
    // possibly-live successor just because our CAS response was lost.
    let handoffVerified = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const swapped = await compareAndSetChatActiveStreamId(
          params.chatId,
          params.currentWorkflowRunId,
          nextRun.runId,
          { onlyIfNotCancelled: true },
        );
        if (swapped) {
          handoffVerified = true;
          break;
        }
      } catch {
        // Read authoritative ownership before deciding whether to cancel.
      }
      try {
        const latest = await getChatById(params.chatId);
        if (
          latest?.status === "cancelled" ||
          !latest ||
          (latest.activeStreamId !== params.currentWorkflowRunId &&
            latest.activeStreamId !== nextRun.runId)
        ) {
          await getRun(nextRun.runId)
            .cancel({
              cancelReason: "Superseded or cancelled during segment handoff",
            })
            .catch(() => {});
          return { continued: false };
        }
        if (latest.activeStreamId === nextRun.runId) {
          handoffVerified = true;
          break;
        }
      } catch {
        // Unknown ownership must not terminate a possibly-running successor.
      }
      if (attempt < 2) await delay(150 * (attempt + 1));
    }
    if (!handoffVerified)
      console.warn(
        "[workflow] Segment ownership not yet confirmed; preserving started successor for self-claim.",
      );

    // 5. Record segment handoff telemetry so intermediate segments appear on Admin Workflows.
    if (params.telemetrySnapshot) {
      await import("@/lib/db/workflow-telemetry")
        .then(({ recordWorkflowRunTelemetry }) =>
          recordWorkflowRunTelemetry(params.telemetrySnapshot!),
        )
        .catch((err) => {
          console.warn(
            "[workflow] Best-effort segment handoff telemetry failed:",
            err,
          );
        });
    }

    console.info(
      `[chat-workflow] Handed off chat ${params.chatId} from segment ${params.currentWorkflowRunId} to ${nextRun.runId} at step ${params.nextStepOffset}`,
    );
    return { continued: true, nextRunId: nextRun.runId };
  } catch (error) {
    if (staged && stagedScope && stagedIntent) {
      // Start (including an unknown commit) is never called twice. Only the
      // exact retained hook may establish the existing successor.
      const prior = await staged
        .readSegmentHandoffIntent(stagedScope)
        .catch(() => null);
      const id =
        prior?.kind === "existing"
          ? await staged
              .recoverSegmentHandoff(stagedScope, prior.intent, startedRunId)
              .catch(() => null)
          : null;
      return id
        ? { continued: true, nextRunId: id }
        : { continued: false, handoffUnconfirmed: true };
    }
    if (startedRunId) {
      console.warn(
        "[workflow] Successor was started before a handoff-side failure; preserving it for self-claim.",
      );
      return { continued: true, nextRunId: startedRunId };
    }
    console.error(
      `[chat-workflow] Failed to hand off segment for chat ${params.chatId}:`,
      error,
    );
    return { continued: false };
  }
}

const BACKGROUND_EMAIL_MIN_DURATION_MS = 5 * 60 * 1000; // 5 minutes

export async function notifyBackgroundTaskCompletedStep(params: {
  userId: string;
  workflowRunId: string;
  chatId: string;
  durationMs: number;
  stepsCount: number;
  costUsd?: number;
}): Promise<void> {
  "use step";

  if (params.durationMs < BACKGROUND_EMAIL_MIN_DURATION_MS) {
    return;
  }

  try {
    const [{ getChatById }, { sendBackgroundTaskCompletedEmail }] =
      await Promise.all([
        import("@/lib/db/sessions"),
        import("@/lib/email/client"),
      ]);
    const chat = await getChatById(params.chatId);
    await sendBackgroundTaskCompletedEmail({
      userId: params.userId,
      workflowRunId: params.workflowRunId,
      chatId: params.chatId,
      chatTitle: chat?.title || "Entry Chat",
      durationMs: params.durationMs,
      stepsCount: params.stepsCount,
      costUsd: params.costUsd,
    });
  } catch (err) {
    console.warn(
      "[workflow] Best-effort background completion email failed:",
      err,
    );
  }
}

export async function notifyChatFailedStep(params: {
  userId: string;
  workflowRunId: string;
  chatId: string;
  errorSummary: string;
  stepsCompleted?: number;
  durationMs?: number;
}): Promise<void> {
  "use step";

  try {
    const [{ getChatById }, { sendChatFailedEmail }] = await Promise.all([
      import("@/lib/db/sessions"),
      import("@/lib/email/client"),
    ]);
    const chat = await getChatById(params.chatId);
    await sendChatFailedEmail({
      userId: params.userId,
      workflowRunId: params.workflowRunId,
      chatId: params.chatId,
      chatTitle: chat?.title || "Entry Chat",
      errorSummary: params.errorSummary,
      stepsCompleted: params.stepsCompleted,
      durationMs: params.durationMs,
    });
  } catch (err) {
    console.warn("[workflow] Best-effort chat failed email failed:", err);
  }
}

export async function finalizeAutomationOrPrReviewRunStep(params: {
  reviewCoverageEvidence?: ReturnType<
    typeof import("@/lib/review/coverage-evidence").collectReviewCoverageEvidence
  >;
  automationRunId?: string;
  automationId?: string;
  prReviewRunId?: string;
  managedClosureSettledOriginRunId?: string;
  isMentionCustomTask?: boolean;
  workflowRunId: string;
  chatId: string;
  userId: string;
  workflowStatus: "completed" | "failed" | "aborted";
  assistantText: string;
  automationReportedFailure?: boolean;
  errorMessage?: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
}): Promise<void> {
  "use step";

  try {
    const { finalizeAutomationOrPrReviewRun } =
      await import("@/lib/automations/finalize");
    if (!params.managedClosureSettledOriginRunId)
      await finalizeAutomationOrPrReviewRun(params);
    if (params.prReviewRunId) {
      if (params.workflowRunId && !params.managedClosureSettledOriginRunId) {
        const { consumeAutomaticReviewTerminal } =
          await import("@/lib/db/automatic-review-requests");
        await consumeAutomaticReviewTerminal({
          reviewRunId: params.prReviewRunId,
          workflowRunId: params.workflowRunId,
          chatId: params.chatId,
          userId: params.userId,
        });
      }
      const { getPrReviewRunById } = await import("@/lib/db/automations");
      const review = await getPrReviewRunById(params.prReviewRunId);
      if (
        review &&
        review.userId === params.userId &&
        review.status !== "queued" &&
        review.status !== "running"
      ) {
        const { reconcileDeferredAutomaticReviews } =
          await import("@/lib/automations/runner");
        await reconcileDeferredAutomaticReviews(review);
      }
    }
  } catch (err) {
    console.error(
      "[workflow] finalizeAutomationOrPrReviewRunStep failed:",
      err,
    );
  }
}
