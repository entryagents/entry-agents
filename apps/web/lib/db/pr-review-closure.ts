import "server-only";
import { and, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "./client";
import type { DrizzleClient } from "./client-impl";
import {
  automaticPrReviewRequests,
  chats,
  prReviewRuns,
  sessions,
} from "./schema";

export type ManagedReviewRunScope = {
  userId: string;
  sessionId: string;
  chatId: string;
  prReviewRunId: string;
  workflowRunId: string;
  /** Initial server-owned launch ID, unchanged across segment handoffs. */
  originWorkflowRunId: string;
};
export type ManagedClosureSettlement =
  | "settled"
  | "ownership_conflict"
  | "not_closed";

function ownedReview(scope: ManagedReviewRunScope) {
  return and(
    eq(prReviewRuns.id, scope.prReviewRunId),
    eq(prReviewRuns.userId, scope.userId),
    eq(sessions.id, scope.sessionId),
    eq(chats.id, scope.chatId),
    eq(sessions.kind, "pr_review"),
    gt(prReviewRuns.prNumber, 0),
    ne(prReviewRuns.headSha, "issue"),
    eq(sessions.prNumber, prReviewRuns.prNumber),
    sql`lower(${sessions.repoOwner}) = lower(${prReviewRuns.repoOwner})`,
    sql`lower(${sessions.repoName}) = lower(${prReviewRuns.repoName})`,
    or(
      isNull(prReviewRuns.workflowRunId),
      eq(prReviewRuns.workflowRunId, scope.originWorkflowRunId),
    ),
  );
}
function reviewJoin(client: Pick<DrizzleClient, "select">) {
  return client
    .select({
      sessionStatus: sessions.status,
      prStatus: sessions.prStatus,
      chatStatus: chats.status,
      activeStreamId: chats.activeStreamId,
      lastSettledStreamId: chats.lastSettledStreamId,
      reviewStatus: prReviewRuns.status,
      reviewWorkflowRunId: prReviewRuns.workflowRunId,
    })
    .from(prReviewRuns)
    .innerJoin(
      sessions,
      and(
        eq(sessions.id, prReviewRuns.sessionId),
        eq(sessions.userId, prReviewRuns.userId),
      ),
    )
    .innerJoin(
      chats,
      and(eq(chats.id, prReviewRuns.chatId), eq(chats.sessionId, sessions.id)),
    );
}
const isClosed = (row: { sessionStatus: string; prStatus: string | null }) =>
  row.sessionStatus === "archived" &&
  (row.prStatus === "closed" || row.prStatus === "merged");
const activeReview = (status: string) =>
  status === "queued" || status === "running";

/** Exact active owned review and authoritative closed/merged archive. */
export async function isManagedReviewClosed(
  scope: ManagedReviewRunScope,
): Promise<boolean> {
  const [row] = await reviewJoin(db)
    .where(
      and(
        ownedReview(scope),
        eq(chats.activeStreamId, scope.workflowRunId),
        inArray(prReviewRuns.status, ["queued", "running"]),
        eq(sessions.status, "archived"),
        inArray(sessions.prStatus, ["closed", "merged"]),
      ),
    )
    .limit(1);
  return Boolean(row);
}

/** Recheck under row locks and settle chat + review together. No generic
 * terminal writer may cancel a newer stream based on a prior read. */
export async function settleManagedReviewClosure(
  scope: ManagedReviewRunScope,
  result: { costUsd: number; durationMs: number },
): Promise<ManagedClosureSettlement> {
  return db.transaction(async (tx) => {
    const [row] = await reviewJoin(tx)
      .where(ownedReview(scope))
      .limit(1)
      .for("update");
    if (!row) return "ownership_conflict";
    // A committed transaction with lost acknowledgement is safe to replay.
    if (
      row.chatStatus === "cancelled" &&
      row.activeStreamId === null &&
      row.lastSettledStreamId === scope.workflowRunId &&
      row.reviewStatus === "cancelled" &&
      row.reviewWorkflowRunId === scope.originWorkflowRunId
    )
      return "settled";
    if (
      row.activeStreamId !== scope.workflowRunId ||
      !activeReview(row.reviewStatus)
    )
      return "ownership_conflict";
    if (!isClosed(row)) return "not_closed";
    const now = new Date();
    const [chat] = await tx
      .update(chats)
      .set({
        status: "cancelled",
        runStatusUpdatedAt: now,
        activeStreamId: null,
        lastSettledStreamId: scope.workflowRunId,
      })
      .where(
        and(
          eq(chats.id, scope.chatId),
          eq(chats.sessionId, scope.sessionId),
          eq(chats.activeStreamId, scope.workflowRunId),
        ),
      )
      .returning({ id: chats.id });
    if (!chat)
      throw new Error(
        "Managed review closure chat ownership changed under lock",
      );
    const [review] = await tx
      .update(prReviewRuns)
      .set({
        status: "cancelled",
        workflowRunId: scope.originWorkflowRunId,
        costUsd: result.costUsd.toFixed(6),
        durationMs: result.durationMs,
        errorMessage: null,
        completedAt: now,
      })
      .where(
        and(
          eq(prReviewRuns.id, scope.prReviewRunId),
          eq(prReviewRuns.userId, scope.userId),
          eq(prReviewRuns.chatId, scope.chatId),
          inArray(prReviewRuns.status, ["queued", "running"]),
        ),
      )
      .returning({ id: prReviewRuns.id });
    if (!review)
      throw new Error(
        "Managed review closure review ownership changed under lock",
      );
    await tx
      .update(automaticPrReviewRequests)
      .set({
        state: "consumed",
        reason: "Authoritative workflow terminal callback.",
        updatedAt: now,
      })
      .where(
        and(
          eq(automaticPrReviewRequests.reviewRunId, scope.prReviewRunId),
          eq(automaticPrReviewRequests.userId, scope.userId),
          eq(automaticPrReviewRequests.state, "starting"),
        ),
      );
    return "settled";
  });
}
