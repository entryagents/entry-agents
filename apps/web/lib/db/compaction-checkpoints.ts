import { and, desc, eq, sql } from "drizzle-orm";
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
  notice: { id: string; payload: unknown };
  checkpoint?: {
    summaryText: string;
    compactedUpToMessageCount: number;
    compactedUpToMessageId: string;
    preTokens: number;
    postTokens: number;
  };
}): Promise<boolean> {
  if (!params.workflowRunId) return false;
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
    if (!session || session.status === "archived") return false;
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
      return false;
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
      if (!anchor) return false;
      await tx.insert(compactionCheckpoints).values({
        id: `ckpt_${nanoid()}`,
        chatId: params.chatId,
        sessionId: params.sessionId,
        ...params.checkpoint,
      });
    }
    // The server generated a fresh notice ID; a collision rolls back the
    // checkpoint instead of silently updating someone else's message.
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
    return true;
  });
}
