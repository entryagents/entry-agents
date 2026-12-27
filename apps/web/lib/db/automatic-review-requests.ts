import { and, asc, desc, eq, inArray, lt, isNull, or } from "drizzle-orm";
import { db } from "./client";
import {
  findReviewAdmissionConflict,
  insertReviewSetup,
  lockReviewAdmissionScope,
  type ReviewSetup,
} from "./pr-review-admission";
import {
  automaticPrReviewRequests as requests,
  type AutomaticPrReviewRequestRow,
  prReviewRuns,
  chats,
  sessions,
} from "./schema";
import {
  AUTOMATIC_REVIEW_BILLING_RETRY_REASON,
  AUTOMATIC_REVIEW_STALE_RETRY_REASON,
  automaticRequestId,
  automaticScopeKey,
  type AutomaticReviewRequest,
  type AutomaticReviewScope,
} from "@/lib/review/automatic-request";

export async function enqueueAutomaticReview(
  payload: AutomaticReviewRequest,
): Promise<AutomaticPrReviewRequestRow> {
  const id = automaticRequestId(payload);
  const [inserted] = await db
    .insert(requests)
    .values({
      id,
      scopeKey: automaticScopeKey(payload),
      userId: payload.userId,
      payload,
      state: "pending",
    })
    .onConflictDoNothing({ target: requests.id })
    .returning();
  if (inserted) return inserted;
  const [existing] = await db
    .select()
    .from(requests)
    .where(eq(requests.id, id))
    .limit(1);
  if (!existing) throw new Error("Automatic review receipt disappeared");
  return existing;
}

export async function listAutomaticReviewRequests(
  scope?: AutomaticReviewScope,
  limit = 10,
) {
  return db
    .select()
    .from(requests)
    .where(
      and(
        inArray(requests.state, ["pending", "starting", "claimed"]),
        scope ? eq(requests.scopeKey, automaticScopeKey(scope)) : undefined,
      ),
    )
    .orderBy(
      scope ? desc(requests.createdAt) : asc(requests.updatedAt),
      desc(requests.id),
    )
    .limit(limit);
}

export async function claimAutomaticReviewRequest(id: string) {
  // The partial unique index also rejects another head's concurrent claim.
  try {
    const [row] = await db
      .update(requests)
      .set({
        state: "claimed",
        claimToken: crypto.randomUUID(),
        hookToken: "entry-review-" + crypto.randomUUID(),
        updatedAt: new Date(),
      })
      .where(and(eq(requests.id, id), eq(requests.state, "pending")))
      .returning();
    return row;
  } catch {
    // No provider/model may be started when the admission cannot be proven.
    console.warn("[auto-review] launch claim unavailable", { id });
    return undefined;
  }
}

export async function beginAutomaticReviewStart(
  id: string,
  claimToken: string,
  reviewRunId: string,
) {
  const [row] = await db
    .update(requests)
    .set({ state: "starting", reviewRunId, updatedAt: new Date() })
    .where(
      and(
        eq(requests.id, id),
        eq(requests.claimToken, claimToken),
        eq(requests.state, "claimed"),
        eq(requests.reviewRunId, reviewRunId),
      ),
    )
    .returning();
  return row;
}

export async function finishAutomaticReviewRequest(
  id: string,
  state: "consumed" | "discarded",
  reason: string,
  claimToken?: string,
) {
  const [row] = await db
    .update(requests)
    .set({ state, reason, updatedAt: new Date() })
    .where(
      and(
        eq(requests.id, id),
        claimToken
          ? and(
              eq(requests.claimToken, claimToken),
              inArray(requests.state, ["claimed", "starting"]),
            )
          : eq(requests.state, "pending"),
      ),
    )
    .returning();
  return row;
}

/** All visible automatic-review setup must share the receipt claim lock.
 * A crash, constraint failure or stale/discarded claim cannot leave an
 * unattached running session, chat or prompt. A committed retry cannot
 * allocate another setup for the same claim. */
export async function createClaimedPrReviewSetup(
  id: string,
  claimToken: string,
  setup: ReviewSetup,
) {
  return db.transaction(async (tx) => {
    await lockReviewAdmissionScope(tx, setup.review);
    const [claim] = await tx
      .select()
      .from(requests)
      .where(
        and(
          eq(requests.id, id),
          eq(requests.state, "claimed"),
          eq(requests.claimToken, claimToken),
        ),
      )
      .for("update");
    if (!claim || claim.reviewRunId)
      throw new Error("Automatic launch claim unavailable");

    // Do not link a different user's workspace, PR or head to the claim.
    // All mutable session/chat foreign keys are constructed in this transaction.
    const { session, review } = setup;
    if (
      claim.userId !== session.userId ||
      claim.userId !== review.userId ||
      claim.scopeKey !== automaticScopeKey(review) ||
      claim.id !== automaticRequestId(review) ||
      session.kind !== "pr_review" ||
      session.readOnlyGithub !== true ||
      session.status !== "running" ||
      session.repoOwner?.toLowerCase() !== review.repoOwner.toLowerCase() ||
      session.repoName?.toLowerCase() !== review.repoName.toLowerCase() ||
      session.prNumber !== review.prNumber ||
      review.status !== "queued" ||
      review.triggerType !== claim.payload.triggerType
    ) {
      throw new Error("Automatic review setup does not match its claim");
    }

    // A manual or mention may have committed a queued review after the
    // webhook's preliminary checks. Recheck while holding the shared scope
    // lock before allocating a session or crossing the external start marker.
    const active = await findReviewAdmissionConflict(tx, review, "automatic");
    if (active) {
      const sameHead =
        active.headSha.toLowerCase() === review.headSha.toLowerCase();
      const [settled] = await tx
        .update(requests)
        .set({
          state: sameHead ? "discarded" : "pending",
          claimToken: null,
          hookToken: null,
          reviewRunId: null,
          reason: sameHead
            ? active.status === "completed"
              ? "This head already has a completed review."
              : "This head already has an active review."
            : "Another review is active; automatic review remains pending.",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(requests.id, id),
            eq(requests.state, "claimed"),
            eq(requests.claimToken, claimToken),
            isNull(requests.reviewRunId),
          ),
        )
        .returning({ id: requests.id });
      if (!settled)
        throw new Error("Automatic launch claim changed during admission");
      return { kind: "active" as const, run: active, sameHead };
    }
    const created = await insertReviewSetup(tx, setup);
    const [linked] = await tx
      .update(requests)
      .set({
        reviewRunId: created.runRecord.id,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(requests.id, id),
          eq(requests.state, "claimed"),
          eq(requests.claimToken, claimToken),
          isNull(requests.reviewRunId),
        ),
      )
      .returning({ id: requests.id });
    if (!linked) throw new Error("Automatic launch claim changed during setup");
    return created;
  });
}

/** Only an unstarted claim is safe to abandon. The external start marker
 * is irreversible and never retried blindly. */
export async function discardUnstartedAutomaticReview(
  id: string,
  claimToken: string,
  staleBefore?: Date,
) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(requests)
      .set({
        state: "discarded",
        reason: "Automatic review stopped before workflow start.",
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(requests.id, id),
          eq(requests.claimToken, claimToken),
          eq(requests.state, "claimed"),
          staleBefore ? lt(requests.updatedAt, staleBefore) : undefined,
        ),
      )
      .returning();
    if (row?.reviewRunId) {
      const [review] = await tx
        .update(prReviewRuns)
        .set({
          status: "failed",
          errorMessage: "Automatic review interrupted before workflow start.",
          completedAt: new Date(),
        })
        .where(
          and(
            eq(prReviewRuns.id, row.reviewRunId),
            eq(prReviewRuns.status, "queued"),
          ),
        )
        .returning();
      if (review?.chatId && review.sessionId) {
        const [settled] = await tx
          .update(chats)
          .set({ status: "failed", runStatusUpdatedAt: new Date() })
          .where(
            and(
              eq(chats.id, review.chatId),
              eq(chats.sessionId, review.sessionId),
              isNull(chats.activeStreamId),
              inArray(chats.status, ["idle", "queued"]),
            ),
          )
          .returning({ id: chats.id });
        if (settled)
          await tx
            .update(sessions)
            .set({ status: "failed" })
            .where(
              and(
                eq(sessions.id, review.sessionId),
                eq(sessions.userId, review.userId),
                eq(sessions.kind, "pr_review"),
                eq(sessions.status, "running"),
              ),
            );
      }
    }
    return row;
  });
}

/**
 * An unavailable billing lookup is retryable only before the external start
 * marker. Preserve already visible history and release the exact claim in one
 * transaction; the failed review's exact marker identifies it as unpaid.
 * If ownership or an active chat changed, roll back and leave the claim for
 * normal reconciliation rather than risk another provider invocation.
 */
export async function requeueUnstartedAutomaticReview(
  id: string,
  claimToken: string,
  staleBefore?: Date,
): Promise<AutomaticPrReviewRequestRow | null> {
  const reason = staleBefore
    ? AUTOMATIC_REVIEW_STALE_RETRY_REASON
    : AUTOMATIC_REVIEW_BILLING_RETRY_REASON;
  return db.transaction(async (tx) => {
    const [claim] = await tx
      .select()
      .from(requests)
      .where(
        and(
          eq(requests.id, id),
          eq(requests.state, "claimed"),
          eq(requests.claimToken, claimToken),
          staleBefore ? lt(requests.updatedAt, staleBefore) : undefined,
        ),
      )
      .for("update");
    if (!claim) return null;
    if (claim.reviewRunId) {
      const [review] = await tx
        .update(prReviewRuns)
        .set({
          status: "failed",
          errorMessage: reason,
          completedAt: new Date(),
        })
        .where(
          and(
            eq(prReviewRuns.id, claim.reviewRunId),
            eq(prReviewRuns.userId, claim.userId),
            eq(prReviewRuns.status, "queued"),
            isNull(prReviewRuns.workflowRunId),
          ),
        )
        .returning();
      if (!review?.chatId || !review.sessionId)
        throw new Error("Unstarted review ownership changed");
      const [chat] = await tx
        .update(chats)
        .set({
          status: "failed",
          runStatusUpdatedAt: new Date(),
        })
        .where(
          and(
            eq(chats.id, review.chatId),
            eq(chats.sessionId, review.sessionId),
            isNull(chats.activeStreamId),
            inArray(chats.status, ["idle", "queued"]),
          ),
        )
        .returning({ id: chats.id });
      if (!chat) throw new Error("Unstarted review chat ownership changed");
      const [session] = await tx
        .update(sessions)
        .set({ status: "failed" })
        .where(
          and(
            eq(sessions.id, review.sessionId),
            eq(sessions.userId, claim.userId),
            eq(sessions.kind, "pr_review"),
            eq(sessions.status, "running"),
          ),
        )
        .returning({ id: sessions.id });
      if (!session)
        throw new Error("Unstarted review session ownership changed");
    }
    const [requeued] = await tx
      .update(requests)
      .set({
        state: "pending",
        claimToken: null,
        hookToken: null,
        reviewRunId: null,
        reason,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(requests.id, id),
          eq(requests.state, "claimed"),
          eq(requests.claimToken, claimToken),
          staleBefore ? lt(requests.updatedAt, staleBefore) : undefined,
        ),
      )
      .returning();
    if (!requeued) throw new Error("Unstarted automatic review claim changed");
    return requeued;
  });
}

/** Rotate unresolved rows to the back of the daily reconciliation batch.
 * Do not touch a claimed row's last-state time (used for stale prestart CAS). */
export async function touchAutomaticReviewRequest(id: string, reason?: string) {
  await db
    .update(requests)
    .set({ updatedAt: new Date(), ...(reason ? { reason } : {}) })
    .where(
      and(
        eq(requests.id, id),
        inArray(requests.state, ["pending", "starting"]),
      ),
    );
}

/** A real workflow's terminal callback is stronger than a missing hook.
 * The callback's run id comes from Workflow metadata, never a webhook or
 * browser. It must match the linked review/chat/user. */
export async function consumeAutomaticReviewTerminal(params: {
  reviewRunId: string;
  workflowRunId: string;
  chatId: string;
  userId: string;
}) {
  return db.transaction(async (tx) => {
    const [review] = await tx
      .update(prReviewRuns)
      .set({ workflowRunId: params.workflowRunId })
      .where(
        and(
          eq(prReviewRuns.id, params.reviewRunId),
          eq(prReviewRuns.userId, params.userId),
          eq(prReviewRuns.chatId, params.chatId),
          inArray(prReviewRuns.status, ["completed", "failed", "cancelled"]),
          or(
            isNull(prReviewRuns.workflowRunId),
            eq(prReviewRuns.workflowRunId, params.workflowRunId),
          ),
        ),
      )
      .returning();
    if (!review) return;
    await tx
      .update(requests)
      .set({
        state: "consumed",
        reason: "Authoritative workflow terminal callback.",
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(requests.reviewRunId, review.id),
          eq(requests.userId, params.userId),
          eq(requests.state, "starting"),
        ),
      );
  });
}
