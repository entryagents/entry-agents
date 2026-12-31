import type { ModelMessage } from "ai";

type HistoryMessage = {
  id: string;
  role: string;
  metadata?: {
    isCompactionNotice?: boolean;
    compactionMeta?: { preTokens: number; postTokens: number };
  };
  parts?: unknown;
};
type Checkpoint = {
  summaryText: string;
  compactedUpToMessageCount: number;
  compactedUpToMessageId?: string;
  exactBoundary?: boolean;
};

// Tier 2 protects up to 12 recent model messages. Keep at least that
// much UI history for older approximate checkpoints, not merely two rows.
const APPROXIMATE_OVERLAP = 12;

export function effectiveCompactionHistory<T extends HistoryMessage>(
  messages: T[],
): T[] {
  return messages.filter((message) => !message.metadata?.isCompactionNotice);
}

export function selectContinuationAssistant<T extends HistoryMessage>(
  messages: T[],
  continuationAssistantId?: string,
): T | undefined {
  return (
    (continuationAssistantId
      ? messages.find(
          (message) =>
            message.id === continuationAssistantId &&
            message.role === "assistant",
        )
      : undefined) ?? messages.at(-1)
  );
}

/**
 * A persisted continuation's current user is the user immediately before
 * its exact active assistant, not the last row of a concurrently loaded
 * history. Refuse missing or ambiguous identity instead of allowing a
 * resumed Plan turn to silently become Build. A later queued message is
 * not authority to change the previous turn's execution policy.
 */
export type ContinuationOriginPolicy = {
  version: 1;
  planMode: boolean;
  guidedTrigger: boolean;
};

/** The receipt contains no prompt text. It binds the two user-message
 * execution-policy classifications actually selected by the predecessor.
 * An ID match alone does not prove the body persisted at ingress matched. */
export function matchesContinuationOriginPolicy(
  observed: ContinuationOriginPolicy,
  expected: unknown,
): boolean {
  return (
    typeof expected === "object" &&
    expected !== null &&
    Object.keys(expected).length === 3 &&
    (expected as ContinuationOriginPolicy).version === 1 &&
    (expected as ContinuationOriginPolicy).planMode === observed.planMode &&
    (expected as ContinuationOriginPolicy).guidedTrigger ===
      observed.guidedTrigger
  );
}

export function isPersistedAssistantCompactionNotice(
  message: HistoryMessage,
): boolean {
  const meta = message.metadata;
  return (
    message.role === "assistant" &&
    message.id.startsWith("compact_") &&
    meta?.isCompactionNotice === true &&
    Number.isSafeInteger(meta.compactionMeta?.preTokens) &&
    Number.isSafeInteger(meta.compactionMeta?.postTokens) &&
    (meta.compactionMeta?.preTokens ?? -1) >= 0 &&
    (meta.compactionMeta?.postTokens ?? -1) >= 0 &&
    Array.isArray(message.parts) &&
    message.parts.length === 1 &&
    message.parts[0]?.type === "text" &&
    typeof message.parts[0]?.text === "string" &&
    message.parts[0].text.startsWith("Conversation compacted (")
  );
}

export function selectPersistedContinuationOrigin<T extends HistoryMessage>(
  messages: T[],
  assistantId: string | undefined,
  originalUserId?: string,
): T | undefined {
  if (!assistantId) return undefined;
  const matches = messages
    .map((message, index) => ({ message, index }))
    .filter(({ message }) => message.id === assistantId);
  if (
    matches.length !== 1 ||
    matches[0]?.message.role !== "assistant" ||
    matches[0].message.metadata?.isCompactionNotice === true
  )
    return undefined;
  // Only server-generated, structurally valid assistant notices may be
  // skipped. Never scan across a conversational assistant boundary.
  const preceding = messages.slice(0, matches[0].index);
  if (
    preceding.some(
      (m) =>
        m.metadata?.isCompactionNotice === true &&
        !isPersistedAssistantCompactionNotice(m),
    )
  )
    return undefined;
  const conversational = preceding.filter(
    (message) => !isPersistedAssistantCompactionNotice(message),
  );
  const origin = conversational.at(-1);
  if (
    !origin ||
    origin.role !== "user" ||
    !Array.isArray(origin.parts) ||
    origin.parts.length === 0 ||
    origin.parts.some(
      (part) =>
        !part ||
        typeof part !== "object" ||
        typeof part.type !== "string" ||
        (part.type === "text" && typeof part.text !== "string"),
    ) ||
    origin.metadata?.isCompactionNotice === true ||
    (originalUserId !== undefined && origin.id !== originalUserId) ||
    // Legacy handoffs have no durable origin ID. Consecutive user rows are
    // ambiguous there, even if the immediately preceding row looks valid.
    (originalUserId === undefined && conversational.at(-2)?.role === "user") ||
    messages.filter((message) => message.id === origin.id).length !== 1
  )
    return undefined;
  return origin;
}

export function restoreCheckpointHistory<T extends HistoryMessage>(
  messages: T[],
  checkpoint?: Checkpoint | null,
): {
  messages: T[];
  summary?: string;
  needsRecheck: boolean;
  summaryIsAdvisory?: boolean;
} {
  if (!checkpoint) return { messages, needsRecheck: false };
  const anchor = checkpoint.compactedUpToMessageId;
  const anchorIndex = anchor
    ? messages.findIndex((message) => message.id === anchor)
    : -1;
  if (anchor && anchorIndex < 0) {
    // Could be a rewind. Never introduce a summary of deleted history.
    return { messages, needsRecheck: true };
  }
  if (anchorIndex < 0) {
    // Legacy continuation segments wrote zero/null even for long chats.
    // Coverage is unknown: keep every raw message, and recheck the actual
    // budget. The old summary is advisory, not a deletion boundary.
    return {
      messages,
      ...(checkpoint.compactedUpToMessageCount === 0 &&
      !checkpoint.exactBoundary
        ? { summary: checkpoint.summaryText, summaryIsAdvisory: true }
        : {}),
      needsRecheck: true,
    };
  }
  const start = checkpoint.exactBoundary
    ? anchorIndex + 1
    : Math.max(0, anchorIndex + 1 - APPROXIMATE_OVERLAP);
  // A checkpoint may not cover a new request, even if the persisted count
  // is wrong. The anchor, rather than the count, determines the cut.
  const lastUser = messages.findLastIndex((message) => message.role === "user");
  const safeStart = Math.min(start, lastUser >= 0 ? lastUser : start);
  return {
    messages: messages.slice(safeStart),
    summary: checkpoint.summaryText,
    needsRecheck: !checkpoint.exactBoundary,
  };
}

// A lightweight size screening check for histories whose few UI rows
// expand to enormous assistant/tool content. Authoritative token estimation
// and compaction still happen in the existing step.
export function shouldMeasureHistory(
  messages: ModelMessage[],
  tokenThreshold: number,
): boolean {
  if (messages.length >= 60) return true;
  return estimatedHistoryTokens(messages) >= tokenThreshold / 2;
}

export function estimatedHistoryTokens(messages: ModelMessage[]): number {
  let chars = 0;
  for (const message of messages) {
    chars += JSON.stringify(message).length;
  }
  return Math.ceil(chars / 4);
}

/** Use identical estimator on both projections; provider cumulative usage
 * and system/tool overhead must not make an expansion look like savings. */
export function isSmallerContextProjection(
  before: ModelMessage[],
  after: ModelMessage[],
): boolean {
  return estimatedHistoryTokens(after) < estimatedHistoryTokens(before);
}

/**
 * Emergency deterministic fallback for an oversized reconstructed prompt.
 * Keep every user message and every assistant tool call/result ID intact.
 * Trim only tool result payloads, without rerunning a potentially mutating
 * command. Original output remains in the stored chat.
 */
export function boundToolResultHistory(
  messages: ModelMessage[],
  contextWindow: number,
): ModelMessage[] {
  const results = messages.flatMap((message) =>
    message.role === "tool"
      ? message.content.filter((part) => part.type === "tool-result")
      : [],
  );
  if (results.length === 0) return messages;
  const limit = Math.max(
    160,
    Math.min(8_000, Math.floor((contextWindow * 2) / results.length)),
  );
  let changed = false;
  const next = messages.map((message): ModelMessage => {
    if (message.role !== "tool") return message;
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== "tool-result") return part;
        const raw = JSON.stringify(part.output);
        if (raw.length <= limit) return part;
        changed = true;
        const excerpt = raw.slice(0, Math.floor(limit * 0.6));
        const end = raw.slice(-Math.floor(limit * 0.25));
        const isError =
          part.output.type === "error-text" ||
          part.output.type === "error-json" ||
          part.output.type === "execution-denied";
        return {
          ...part,
          output: {
            type: isError ? ("error-text" as const) : ("text" as const),
            value:
              excerpt +
              "\n[Tool output shortened during context recovery; command already executed.]\n" +
              end,
          },
        };
      }),
    };
  });
  return changed ? next : messages;
}

// Preserve the active request verbatim if a long-running assistant's tool
// history pushed it out of the protected recent tail. Also retain consecutive
// user prompts that may not yet have been processed.
export function latestUserRequestsBeforeTail(
  messages: ModelMessage[],
  tailStart: number,
): ModelMessage[] {
  const isRequest = (message: ModelMessage | undefined) =>
    message?.role === "user" &&
    !(typeof message.content === "string"
      ? message.content.startsWith("<compaction-checkpoint>")
      : message.content.some(
          (part) =>
            part.type === "text" &&
            part.text.startsWith("<compaction-checkpoint>"),
        ));
  const latest = messages.findLastIndex(isRequest);
  if (latest < 0 || latest >= tailStart) return [];
  let start = latest;
  while (start > 0 && isRequest(messages[start - 1])) start--;
  return messages.slice(start, latest + 1);
}
