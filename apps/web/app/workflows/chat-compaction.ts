import type { ModelMessage } from "ai";
import { normalizeToolMessagePairs } from "@entry-agents/agent/tool-message-pairing";
import {
  isSmallerContextProjection,
  latestUserRequestsBeforeTail,
} from "@/lib/compact/continuation";
import { withoutUndefined } from "@/app/workflows/serialization";
import {
  buildCompactionPrompt,
  buildFallbackCompactionSummary,
  buildOlderMessagesDigest,
  decodeCheckpointSummary,
} from "@/lib/compact/helpers";

export {
  buildEmergencyCompactionHistory,
  buildFallbackCompactionSummary,
  buildOlderMessagesDigest,
  summarizeMessagePartForDigest,
} from "@/lib/compact/helpers";

export type SerializableCompactionCheckpoint = {
  summaryText: string;
  compactedUpToMessageCount: number;
  compactedUpToMessageId?: string;
  exactBoundary?: boolean;
};

/**
 * Defensive guard against AI_MissingToolResultsError (real incident,
 * 2026-08-17: a chat's turn started failing identically on every retry --
 * "Tool result is missing for tool call X" -- 4 attempts in a row, same
 * toolCallId every time, then a fatal AI_NoOutputGeneratedError once the
 * Workflow SDK's step retries ran out). Root cause: `modelMessages` is
 * appended to directly across step iterations (see
 * `modelMessages.push(...result.responseMessages)` in the main loop)
 * using the raw AI SDK response messages, which is NOT run back
 * through `convertMessages`'s `ignoreIncompleteToolCalls: true` --
 * that sanitization only ever runs once, on the turn's ORIGINAL history
 * from the DB. If a tool-call ends up in `response.messages` without a
 * matching tool-result (e.g. the step aborted mid tool-execution from
 * real-time credit-exhaustion/turn-spend-cap billing, or any other path
 * that stops generation between the tool-call and its result), that
 * broken pair then poisons every subsequent model call for the rest of
 * the turn -- and because the Workflow SDK retries the exact same step
 * input on transient failures, it fails the identical way every retry
 * until the whole turn dies with an empty response.
 *
 * Called right after every append to `modelMessages` and after compaction
 * slicing so the array going into the next `runAgentStep` call can never
 * contain an orphaned tool-call, regardless of which path produced it.
 * Mutates the array in place (via splice) since `modelMessages` is a
 * `const` binding to a shared array across the loop.
 */
export function stripDanglingToolCalls(messages: ModelMessage[]): void {
  const sanitized = normalizeToolMessagePairs(messages);
  if (sanitized !== messages) messages.splice(0, messages.length, ...sanitized);
}

export const loadCompactionCheckpointStep = async (
  chatId: string,
): Promise<SerializableCompactionCheckpoint | null> => {
  "use step";
  try {
    const { getLatestCompactionCheckpoint } =
      await import("@/lib/db/compaction-checkpoints");
    const row = await getLatestCompactionCheckpoint(chatId);
    if (!row || !row.summaryText) {
      return null;
    }
    const decoded = decodeCheckpointSummary(row.summaryText);
    return withoutUndefined({
      summaryText: decoded.summaryText,
      compactedUpToMessageCount: row.compactedUpToMessageCount,
      ...(row.compactedUpToMessageId
        ? { compactedUpToMessageId: row.compactedUpToMessageId }
        : {}),
      ...(decoded.exactBoundary ? { exactBoundary: true } : {}),
    });
  } catch (err) {
    console.warn(
      `[chat-workflow] Failed to load compaction checkpoint for chat ${chatId}:`,
      err,
    );
    return null;
  }
};

export const compactAndCheckpointStep = async (params: {
  messages: ModelMessage[];
  modelId: string;
  contextWindowOverride?: number;
  compactionThresholdOverride?: number;
  lastKnownInputTokens?: number;
  chatId: string;
  sessionId: string;
  userId: string;
  totalUiMessageCount: number;
  lastUiMessageId?: string;
  forceTier2?: boolean;
  focusInstructions?: string;
}): Promise<{
  messages: ModelMessage[];
  changed: boolean;
  didCheckpoint: boolean;
  postTokens?: number;
}> => {
  "use step";
  // The pinned Workflow runtime exposes the actual run inside a step,
  // including older serialized arguments. Missing context cannot authorize
  // a new durable publication or a new summarization request.
  let workflowRunId: string;
  try {
    const { getWorkflowMetadata } = await import("workflow");
    workflowRunId = getWorkflowMetadata().workflowRunId;
    if (!workflowRunId) throw new Error("Missing Workflow identity");
  } catch {
    return { messages: params.messages, changed: false, didCheckpoint: false };
  }
  const unchanged = () => ({
    messages: params.messages,
    changed: false,
    didCheckpoint: false,
  });
  const { generateText } = await import("ai");
  const {
    compactMessagesWithStats,
    estimateMessagesTokens,
    runWithCompactionSink,
    selectProtectedRecentStart,
    SYSTEM_AND_TOOLS_OVERHEAD_TOKENS,
  } = await import("@entry-agents/agent");
  const { recordCompactionEvent } = await import("@/lib/db/compaction");
  const { publishAutomaticCompactionIfOwned } =
    await import("@/lib/db/compaction-checkpoints");

  const tier1 = await runWithCompactionSink(
    (event) =>
      recordCompactionEvent(event, {
        userId: params.userId,
        chatId: params.chatId,
        sessionId: params.sessionId,
      }),
    async () =>
      compactMessagesWithStats({
        messages: params.messages,
        model: params.modelId,
        contextWindowOverride: params.contextWindowOverride,
        compactionThresholdOverride: params.compactionThresholdOverride,
        lastKnownInputTokens: params.lastKnownInputTokens,
      }),
  );

  const persistAutoCompactionNotice = async (
    preTokens: number,
    postTokens: number,
    checkpoint?: {
      summaryText: string;
      compactedUpToMessageCount: number;
      compactedUpToMessageId: string;
      preTokens: number;
      postTokens: number;
    },
  ): Promise<boolean> => {
    try {
      const { nanoid } = await import("nanoid");
      const { formatTokens } =
        await import("@entry-agents/shared/lib/tool-state");
      const noticeMessage = {
        id: `compact_${nanoid()}`,
        role: "assistant" as const,
        parts: [
          {
            type: "text" as const,
            text: `Conversation compacted (${formatTokens(preTokens)} → ${formatTokens(postTokens)} tokens · automatic)`,
          },
        ],
        metadata: {
          isCompactionNotice: true,
          compactionMeta: { preTokens, postTokens },
          lastStepUsage: {
            inputTokens: postTokens,
            outputTokens: 0,
            totalTokens: postTokens,
            inputTokenDetails: {
              noCacheTokens: postTokens,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            },
            outputTokenDetails: {
              textTokens: 0,
              reasoningTokens: 0,
            },
          },
        },
      };
      return await publishAutomaticCompactionIfOwned({
        chatId: params.chatId,
        sessionId: params.sessionId,
        userId: params.userId,
        workflowRunId,
        notice: { id: noticeMessage.id, payload: noticeMessage },
        ...(checkpoint ? { checkpoint } : {}),
      });
    } catch {
      // Database exceptions may include summary text in their parameters.
      // Never log raw publication errors or checkpoint payloads.
      console.warn("[chat-workflow] Auto-compaction publication unconfirmed");
      return false;
    }
  };

  if (!tier1.needsCheckpointSummary && !params.forceTier2) {
    const nextTier1Messages = tier1.didCompact
      ? [...tier1.messages]
      : params.messages;
    if (tier1.didCompact) {
      stripDanglingToolCalls(nextTier1Messages);
      if (
        !(await persistAutoCompactionNotice(tier1.preTokens, tier1.postTokens))
      )
        return unchanged();
    }
    return withoutUndefined({
      messages: nextTier1Messages,
      changed: tier1.didCompact,
      didCheckpoint: false,
      ...(tier1.didCompact ? { postTokens: tier1.postTokens } : {}),
    });
  }

  let tailStart =
    tier1.protectedTailStart > 0
      ? tier1.protectedTailStart
      : selectProtectedRecentStart(tier1.messages);
  while (
    tailStart < tier1.messages.length &&
    tier1.messages[tailStart]?.role === "tool"
  ) {
    tailStart++;
  }
  // Summarize from the pre-masked `params.messages` (when aligned with
  // `tier1.messages`) so the Tier 2 summarizer sees real tool inputs, outputs,
  // commands, and errors instead of Tier 1's "[Older tool output removed...]"
  // placeholders.
  const sourceMessages =
    params.messages.length === tier1.messages.length
      ? params.messages
      : tier1.messages;
  const olderMessages = sourceMessages.slice(0, tailStart);
  if (olderMessages.length < 2) {
    const fallbackMessages = tier1.didCompact
      ? [...tier1.messages]
      : params.messages;
    if (tier1.didCompact) {
      stripDanglingToolCalls(fallbackMessages);
    }
    return withoutUndefined({
      messages: fallbackMessages,
      changed: tier1.didCompact,
      didCheckpoint: false,
      ...(tier1.didCompact ? { postTokens: tier1.postTokens } : {}),
    });
  }

  const digestText = buildOlderMessagesDigest(olderMessages);
  const compactionSystemPrompt =
    "You compress an ongoing software-engineering conversation into a concise, accurate handoff checkpoint. Preserve facts, file paths, commands, and errors verbatim; omit filler.";
  const compactionPrompt = buildCompactionPrompt(
    digestText,
    params.focusInstructions,
  );
  let summaryText = "";

  try {
    const { isScaleDownConfigured, scaleDownSummarize } =
      await import("@entry-agents/agent");
    if (isScaleDownConfigured()) {
      const compressedSummary = await scaleDownSummarize({
        text: compactionPrompt,
        instructions: compactionSystemPrompt,
        maxTokens: 1200,
      });
      if (compressedSummary) {
        summaryText = compressedSummary.trim();
      }
    }
  } catch (err) {
    console.warn(
      `[chat-workflow] ScaleDown Tier 2 summarizer failed for chat ${params.chatId}; falling back to gateway LLM:`,
      err,
    );
  }

  if (!summaryText) {
    try {
      const { resolveGatewayModel } = await import("@/lib/models-with-context");
      const modelInstance = await resolveGatewayModel(params.modelId);
      const { text } = await generateText({
        model: modelInstance,
        maxOutputTokens: 1200,
        system: compactionSystemPrompt,
        prompt: compactionPrompt,
      });
      summaryText = text.trim();
    } catch (err) {
      console.warn(
        `[chat-workflow] Tier 2 summarizer failed for chat ${params.chatId}; using deterministic fallback:`,
        err,
      );
    }
  }

  if (!summaryText) {
    summaryText = buildFallbackCompactionSummary(olderMessages);
  }

  const checkpointMessage: ModelMessage = {
    role: "user",
    content: [
      {
        type: "text",
        text: `<compaction-checkpoint>\n${summaryText}\n\n[Automatic compaction completed mid-task. Continue executing the active request immediately from where you left off without stopping or asking for confirmation.]\n</compaction-checkpoint>`,
      },
    ],
  };

  const tailMessages = tier1.messages.slice(tailStart);
  let safeTailOffset = 0;
  while (
    safeTailOffset < tailMessages.length &&
    tailMessages[safeTailOffset]?.role === "tool"
  ) {
    safeTailOffset++;
  }

  const nextMessages: ModelMessage[] = [
    checkpointMessage,
    ...latestUserRequestsBeforeTail(sourceMessages, tailStart),
    ...tailMessages.slice(safeTailOffset),
  ];
  stripDanglingToolCalls(nextMessages);

  if (!isSmallerContextProjection(tier1.messages, nextMessages)) {
    // A long summary or a preserved large active request may entirely offset
    // the removed history. Keep the better Tier 1 projection, do not claim a
    // successful checkpoint or replace raw history with a larger summary.
    const fallbackMessages = tier1.didCompact
      ? [...tier1.messages]
      : params.messages;
    if (tier1.didCompact) {
      stripDanglingToolCalls(fallbackMessages);
      if (
        !(await persistAutoCompactionNotice(tier1.preTokens, tier1.postTokens))
      )
        return unchanged();
    }
    return withoutUndefined({
      messages: fallbackMessages,
      changed: tier1.didCompact,
      didCheckpoint: false,
      ...(tier1.didCompact ? { postTokens: tier1.postTokens } : {}),
    });
  }
  const postTokens =
    estimateMessagesTokens(nextMessages) + SYSTEM_AND_TOOLS_OVERHEAD_TOKENS;

  // Never persist a checkpoint with an unknown boundary. Its summary can
  // still be used for the current in-memory turn; the next turn will
  // reconstruct the original history rather than trusting a zero cutoff.
  const checkpoint =
    params.totalUiMessageCount > 0 && params.lastUiMessageId
      ? {
          summaryText,
          compactedUpToMessageCount: params.totalUiMessageCount,
          compactedUpToMessageId: params.lastUiMessageId,
          preTokens: tier1.preTokens,
          postTokens,
        }
      : undefined;
  if (
    !(await persistAutoCompactionNotice(
      tier1.preTokens,
      postTokens,
      checkpoint,
    ))
  )
    return unchanged();
  const checkpointSaved = Boolean(checkpoint);

  await recordCompactionEvent(
    {
      preCompactTokens: tier1.preTokens,
      postCompactTokens: postTokens,
      contextWindowTokens: tier1.contextWindow,
      threshold: params.compactionThresholdOverride ?? 0.95,
      compactedToolCalls: olderMessages.length,
      compactedAnonymousToolResults: 0,
      modelId: params.modelId,
    },
    {
      userId: params.userId,
      chatId: params.chatId,
      sessionId: params.sessionId,
    },
  ).catch(() => {});

  return withoutUndefined({
    messages: nextMessages,
    changed: true,
    didCheckpoint: checkpointSaved,
    postTokens,
  });
};
