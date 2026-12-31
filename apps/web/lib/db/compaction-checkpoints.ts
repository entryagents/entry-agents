import { createHash } from "node:crypto";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "./client";
import {
  chatMessages,
  chats,
  compactionCheckpoints,
  sessions,
  type CompactionCheckpointRow,
} from "./schema";

export async function getLatestCompactionCheckpoint(
  chatId: string,
): Promise<CompactionCheckpointRow | null> {
  const [row] = await db
    .select()
    .from(compactionCheckpoints)
    .where(eq(compactionCheckpoints.chatId, chatId))
    .orderBy(desc(compactionCheckpoints.createdAt))
    .limit(1);
  return row ?? null;
}

export async function saveCompactionCheckpoint(params: {
  chatId: string;
  sessionId?: string | null;
  summaryText: string;
  compactedUpToMessageCount: number;
  compactedUpToMessageId?: string | null;
  preTokens: number;
  postTokens: number;
}): Promise<CompactionCheckpointRow> {
  const [row] = await db
    .insert(compactionCheckpoints)
    .values({
      id: `ckpt_${nanoid()}`,
      chatId: params.chatId,
      sessionId: params.sessionId ?? null,
      summaryText: params.summaryText,
      compactedUpToMessageCount: params.compactedUpToMessageCount,
      compactedUpToMessageId: params.compactedUpToMessageId ?? null,
      preTokens: params.preTokens,
      postTokens: params.postTokens,
    })
    .returning();
  return row;
}

// One durable Workflow logical step, not its retry attempt or UI anchor.
export function automaticCompactionPublicationIds(
  workflowRunId: string,
  stepId: string,
) {
  const key = createHash("sha256")
    .update(JSON.stringify(["auto-compaction-v1", workflowRunId, stepId]))
    .digest("hex");
  return { checkpointId: `ckpt_auto_${key}`, noticeId: `compact_auto_${key}` };
}

export type AutomaticCompactionPublication =
  | "published"
  | "replayed"
  | "denied";

/** Automatic publication only. A summarizer may finish after Stop or handoff.
 * Serialize the notice/checkpoint with chat ownership under the same row
 * lock used by Stop and stream claims. The manual API retains its own path.
 * No remote compute or provider call takes place inside this transaction.
 */
export async function publishAutomaticCompactionIfOwned(params: {
  chatId: string;
  sessionId: string;
  userId: string;
  workflowRunId: string;
  stepId: string;
  projectionDigest: string | null;
  notice: {
    id: string;
    payload: {
      id: string;
      role: "assistant";
      metadata: {
        autoCompactionReceipt: {
          version: 1;
          checkpoint: boolean;
          projectionDigest: string | null;
        };
      };
    };
  };
  checkpoint?: {
    summaryText: string;
    compactedUpToMessageCount: number;
    compactedUpToMessageId: string;
    preTokens: number;
    postTokens: number;
  };
}): Promise<AutomaticCompactionPublication> {
  if (!params.workflowRunId || !params.stepId) return "denied";
  const { checkpointId, noticeId } = automaticCompactionPublicationIds(
    params.workflowRunId,
    params.stepId,
  );
  const marker = params.notice.payload.metadata.autoCompactionReceipt;
  if (
    params.notice.id !== noticeId ||
    params.notice.payload.id !== noticeId ||
    params.notice.payload.role !== "assistant" ||
    marker.version !== 1 ||
    marker.checkpoint !== Boolean(params.checkpoint) ||
    marker.projectionDigest !== params.projectionDigest ||
    (params.projectionDigest !== null &&
      !/^[a-f0-9]{64}$/.test(params.projectionDigest))
  )
    return "denied";
  return db.transaction(async (tx) => {
    // Match the existing compaction and continuity owner lock order:
    // session SHARE before chat UPDATE. Stop and active-stream claims
    // serialize with this publication through the same chat row.
    const [session] = await tx
      .select({ id: sessions.id, status: sessions.status })
      .from(sessions)
      .where(
        and(
          eq(sessions.id, params.sessionId),
          eq(sessions.userId, params.userId),
        ),
      )
      .for("share");
    if (!session || session.status === "archived") return "denied";
    const [chat] = await tx
      .select({ status: chats.status, activeStreamId: chats.activeStreamId })
      .from(chats)
      .where(
        and(eq(chats.id, params.chatId), eq(chats.sessionId, params.sessionId)),
      )
      .for("update");
    if (
      !chat ||
      chat.status !== "running" ||
      chat.activeStreamId !== params.workflowRunId
    )
      return "denied";
    if (params.checkpoint) {
      const [anchor] = await tx
        .select({ id: chatMessages.id })
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.id, params.checkpoint.compactedUpToMessageId),
            eq(chatMessages.chatId, params.chatId),
          ),
        )
        .limit(1);
      if (!anchor) return "denied";
    }
    // An earlier delivery may have committed before its SDK result ACK.
    // A same-step readback is allowed only for the exact complete receipt,
    // including the projection digest; no revision/activity write on replay.
    const [oldCheckpoint] = await tx
      .select()
      .from(compactionCheckpoints)
      .where(eq(compactionCheckpoints.id, checkpointId))
      .limit(1);
    const [oldNotice] = await tx
      .select({
        chatId: chatMessages.chatId,
        role: chatMessages.role,
        matchesPayload: sql<boolean>`${chatMessages.parts} = ${JSON.stringify(params.notice.payload)}::jsonb`,
      })
      .from(chatMessages)
      .where(eq(chatMessages.id, noticeId))
      .limit(1);
    if (oldCheckpoint || oldNotice) {
      const requested = params.checkpoint;
      const checkpointMatches = requested
        ? oldCheckpoint?.chatId === params.chatId &&
          oldCheckpoint.sessionId === params.sessionId &&
          oldCheckpoint.summaryText === requested.summaryText &&
          oldCheckpoint.compactedUpToMessageCount ===
            requested.compactedUpToMessageCount &&
          oldCheckpoint.compactedUpToMessageId ===
            requested.compactedUpToMessageId &&
          oldCheckpoint.preTokens === requested.preTokens &&
          oldCheckpoint.postTokens === requested.postTokens
        : !oldCheckpoint;
      if (
        !params.projectionDigest ||
        !checkpointMatches ||
        oldNotice?.chatId !== params.chatId ||
        oldNotice.role !== "assistant" ||
        oldNotice.matchesPayload !== true
      )
        return "denied";
      // A later legitimate step may have published at this same anchor.
      // The old receipt remains historical evidence, not permission to
      // adopt its earlier projection after a newer publication.
      const [newerCheckpoint] = await tx
        .select({ id: compactionCheckpoints.id })
        .from(compactionCheckpoints)
        .where(
          and(
            eq(compactionCheckpoints.chatId, params.chatId),
            ne(compactionCheckpoints.id, checkpointId),
            sql`${compactionCheckpoints.createdAt} >= (select ${chatMessages.createdAt} from ${chatMessages} where ${chatMessages.id} = ${noticeId})`,
          ),
        )
        .limit(1);
      const [newerNotice] = await tx
        .select({ id: chatMessages.id })
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.chatId, params.chatId),
            ne(chatMessages.id, noticeId),
            sql`${chatMessages.parts}->'metadata'->>'isCompactionNotice' = 'true'`,
            sql`${chatMessages.createdAt} >= (select created_at from chat_messages where id = ${noticeId})`,
          ),
        )
        .limit(1);
      if (newerCheckpoint || newerNotice) return "denied";
      return "replayed";
    }
    if (params.checkpoint) {
      await tx.insert(compactionCheckpoints).values({
        id: checkpointId,
        chatId: params.chatId,
        sessionId: params.sessionId,
        ...params.checkpoint,
      });
    }
    // A deterministic ID collision rolls back the whole transaction rather
    // than mutating a receipt from another scope.
    await tx.insert(chatMessages).values({
      id: params.notice.id,
      chatId: params.chatId,
      role: "assistant",
      parts: params.notice.payload,
    });
    const now = new Date();
    await tx
      .update(chats)
      .set({
        assistantCheckpointRevision: sql`${chats.assistantCheckpointRevision} + 1`,
        lastAssistantMessageAt: now,
        updatedAt: now,
      })
      .where(eq(chats.id, params.chatId));
    return "published";
  });
}
