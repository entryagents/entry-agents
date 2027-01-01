import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { DrizzleClient } from "./client-impl";
import {
  chatContinuityEvents,
  chatContinuityHeads,
  chats,
  sessions,
} from "./schema";

export type ContinuityJournalTx = Parameters<
  Parameters<DrizzleClient["transaction"]>[0]
>[0];
export const CONTINUITY_EVENT_VERSION = 1;
export const QUEUE_ACCEPTED_KIND = "queue_prompt_accepted" as const;
export const ASSISTANT_SETTLED_KIND = "assistant_terminal_settled" as const;
export const QUEUE_MATERIALIZED_KIND = "queued_prompt_materialized" as const;

/** Single explicitly selected pilot account; disabled by default. */
export function continuityPilotUserId(): string | undefined {
  return process.env.ENTRY_CONTINUITY_SHADOW_USER_ID || undefined;
}

export function isBoundedContinuityId(value: string): boolean {
  return !!value && Buffer.byteLength(value) <= 256 && !value.includes("\0");
}

/** Caller MUST own the chat row lock in this transaction. The generation
 * is committed with its journal event; a rolled-back allocation is not a
 * materialization receipt. */
export async function allocateContinuitySequence(
  tx: ContinuityJournalTx,
  chatId: string,
): Promise<bigint> {
  const [head] = await tx
    .insert(chatContinuityHeads)
    .values({ chatId, lastSequence: sql<bigint>`1` })
    .onConflictDoUpdate({
      target: chatContinuityHeads.chatId,
      set: { lastSequence: sql`${chatContinuityHeads.lastSequence} + 1` },
    })
    .returning({ sequence: chatContinuityHeads.lastSequence });
  if (!head) throw new Error("Chat continuity journal head was not allocated");
  return head.sequence;
}

/** Caller MUST own the chat row lock in this same transaction, and must have
 * already applied the factual domain mutation. All producers share this
 * allocator: one per-chat order, no global sequence or replay allocation. */
export async function appendContinuityEvent(
  tx: ContinuityJournalTx,
  event: Omit<
    typeof chatContinuityEvents.$inferInsert,
    "sequence" | "createdAt"
  >,
): Promise<string> {
  const sequence = await allocateContinuitySequence(tx, event.chatId);
  await tx.insert(chatContinuityEvents).values({ ...event, sequence });
  return sequence.toString();
}

/** Discover the configured tenant for an internal workflow; lock only the
 * associated session before taking the chat lock. The caller then verifies
 * the locked chat still belongs to this exact session. No lookup when off. */
export async function lockContinuityPilotSession(
  tx: ContinuityJournalTx,
  chatId: string,
  pilotUserId: string,
): Promise<{ sessionId: string; tenantId: string } | undefined> {
  const [scope] = await tx
    .select({ sessionId: sessions.id, tenantId: sessions.userId })
    .from(sessions)
    .innerJoin(chats, eq(chats.sessionId, sessions.id))
    .where(and(eq(chats.id, chatId), eq(sessions.userId, pilotUserId)))
    .for("share", { of: sessions });
  return scope;
}

export type TerminalSettlementStatus = "completed" | "failed";
export type TerminalSettlementReceipt = {
  commandId: string;
  sequence: string;
  assistantMessageId: string;
  terminalStatus: TerminalSettlementStatus;
  appliedCheckpointRevision: number;
};

type TerminalFact = {
  chatId: string;
  tenantId: string;
  workflowRunId: string;
  assistantMessageId: string;
  terminalStatus: TerminalSettlementStatus;
  appliedCheckpointRevision: number;
};

/** Only bounded identifiers and the already committed-in-transaction status
 * and revision enter the event. No message/metadata contents are hashed or
 * duplicated. Revision is evidence, not the journal's sequence allocator. */
export async function appendTerminalSettlement(
  tx: ContinuityJournalTx,
  fact: TerminalFact,
): Promise<TerminalSettlementReceipt> {
  const {
    chatId,
    tenantId,
    workflowRunId,
    assistantMessageId,
    terminalStatus,
    appliedCheckpointRevision,
  } = fact;
  const payloadHash = createHash("sha256")
    .update(
      JSON.stringify({
        version: CONTINUITY_EVENT_VERSION,
        kind: ASSISTANT_SETTLED_KIND,
        workflowRunId,
        assistantMessageId,
        terminalStatus,
        appliedCheckpointRevision,
      }),
    )
    .digest("hex");
  const sequence = await appendContinuityEvent(tx, {
    chatId,
    tenantId,
    version: CONTINUITY_EVENT_VERSION,
    kind: ASSISTANT_SETTLED_KIND,
    commandId: workflowRunId,
    payloadHash,
    assistantMessageId,
    terminalStatus,
    appliedCheckpointRevision,
  });
  return {
    commandId: workflowRunId,
    sequence,
    assistantMessageId,
    terminalStatus,
    appliedCheckpointRevision,
  };
}

/** First durable user-row materialization from a queued prompt. The stable
 * command ID is the actual inserted user message ID, not a dequeue attempt.
 * This proves neither workflow launch nor every queue removal. */
export async function appendQueuedPromptMaterialization(
  tx: ContinuityJournalTx,
  fact: {
    chatId: string;
    tenantId: string;
    userMessageId: string;
    queueAfterCount: number;
  },
): Promise<string> {
  const { chatId, tenantId, userMessageId, queueAfterCount } = fact;
  // The caller holds the chat lock. A user may have deleted the original
  // row before a restored item is materialized again; it is still the same
  // logical message ID, so preserve its first receipt and do not allocate.
  const [prior] = await tx
    .select({
      sequence: chatContinuityEvents.sequence,
      tenantId: chatContinuityEvents.tenantId,
      version: chatContinuityEvents.version,
    })
    .from(chatContinuityEvents)
    .where(
      and(
        eq(chatContinuityEvents.chatId, chatId),
        eq(chatContinuityEvents.kind, QUEUE_MATERIALIZED_KIND),
        eq(chatContinuityEvents.commandId, userMessageId),
      ),
    )
    .limit(1);
  if (prior) {
    if (
      prior.tenantId !== tenantId ||
      prior.version !== CONTINUITY_EVENT_VERSION
    )
      throw new Error("Queued prompt materialization receipt scope conflict");
    return prior.sequence.toString();
  }
  const payloadHash = createHash("sha256")
    .update(
      JSON.stringify({
        version: CONTINUITY_EVENT_VERSION,
        kind: QUEUE_MATERIALIZED_KIND,
        userMessageId,
        queueAfterCount,
      }),
    )
    .digest("hex");
  return appendContinuityEvent(tx, {
    chatId,
    tenantId,
    version: CONTINUITY_EVENT_VERSION,
    kind: QUEUE_MATERIALIZED_KIND,
    commandId: userMessageId,
    payloadHash,
    queueAfterCount,
  });
}
