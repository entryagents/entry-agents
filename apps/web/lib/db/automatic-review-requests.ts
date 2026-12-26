import { and, asc, desc, eq, inArray, lt } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "./client";
import {
  automaticPrReviewRequests as requests,
  type AutomaticPrReviewRequestRow,
  type NewPrReviewRunRow,
  prReviewRuns,
} from "./schema";
import {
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

/** Make the active review row and queue association one transaction; a
 * crash cannot leave an unlinked review blocking subsequent heads. */
export async function createClaimedPrReviewRun(
  id: string,
  claimToken: string,
  data: Omit<NewPrReviewRunRow, "id" | "createdAt">,
) {
  return db.transaction(async (tx) => {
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
    const [run] = await tx
      .insert(prReviewRuns)
      .values({ ...data, id: `prev_${nanoid(12)}` })
      .returning();
    if (!run) throw new Error("Could not reserve automatic review run");
    await tx
      .update(requests)
      .set({ reviewRunId: run.id, updatedAt: new Date() })
      .where(eq(requests.id, id));
    return run;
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
    if (row?.reviewRunId)
      await tx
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
        );
    return row;
  });
}
