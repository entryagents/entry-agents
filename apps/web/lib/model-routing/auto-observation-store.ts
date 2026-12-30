import "server-only";
import { sql, and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import {
  autoDecisionObservations,
  chats,
  sessions,
  chatMessages,
} from "@/lib/db/schema";
import {
  sanitizeAutoDecisionObservation,
  type AutoDecisionObservation,
} from "./auto-observation";

export function isAutoObservationEnabled(): boolean {
  return process.env.ENTRY_AUTO_OBSERVATION_ENABLED === "1";
}

/** This operation is not a provider admission/dispatch, only an observation
 * of a decision already made by legacy Auto. The exact initial active chat
 * claim and persisted user input are checked together under a chat row lock. */
export async function recordAutoDecisionObservation(input: {
  userId: string;
  sessionId: string;
  chatId: string;
  userMessageId: string;
  assistantMessageId: string;
  workflowRunId: string;
  observation: AutoDecisionObservation;
}): Promise<boolean> {
  if (!isAutoObservationEnabled()) return false;
  const observation = sanitizeAutoDecisionObservation(input.observation);
  if (!observation) return false;
  return db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ id: chats.id })
      .from(chats)
      .innerJoin(sessions, eq(sessions.id, chats.sessionId))
      .innerJoin(
        chatMessages,
        and(
          eq(chatMessages.chatId, chats.id),
          eq(chatMessages.id, input.userMessageId),
          eq(chatMessages.role, "user"),
        ),
      )
      .where(
        and(
          eq(chats.id, input.chatId),
          eq(sessions.id, input.sessionId),
          eq(sessions.userId, input.userId),
          eq(chats.activeStreamId, input.workflowRunId),
          eq(chats.status, "running"),
          sql`${chats.activeAssistantIdentity}->>'workflowRunId' = ${input.workflowRunId}`,
          sql`${chats.activeAssistantIdentity}->>'assistantMessageId' = ${input.assistantMessageId}`,
        ),
      )
      .for("update", { of: chats })
      .limit(1);
    if (!owner) return false;
    const [inserted] = await tx
      .insert(autoDecisionObservations)
      .values({
        id: nanoid(),
        userId: input.userId,
        sessionId: input.sessionId,
        chatId: input.chatId,
        userMessageId: input.userMessageId,
        assistantMessageId: input.assistantMessageId,
        originWorkflowRunId: input.workflowRunId,
        observation,
        trainingEligible: false,
      })
      .onConflictDoNothing({
        target: [
          autoDecisionObservations.userId,
          autoDecisionObservations.chatId,
          autoDecisionObservations.userMessageId,
        ],
      })
      .returning({ id: autoDecisionObservations.id });
    return Boolean(inserted);
  });
}

/** Bounded physical deletion on the authenticated maintenance cron, even
 * after collection is disabled. No customer rows or image/usage data read. */
export async function pruneExpiredAutoDecisions(): Promise<number> {
  const rows = await db.execute<{ count: number }>(sql`
    WITH removed AS (
      DELETE FROM auto_decision_observations WHERE id IN (
        SELECT id FROM auto_decision_observations
        WHERE expires_at <= now() ORDER BY expires_at LIMIT 10000
      ) RETURNING 1
    ) SELECT count(*)::integer AS count FROM removed
  `);
  return Number(rows[0]?.count ?? 0);
}
