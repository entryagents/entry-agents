import { and, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
  automaticScopeKey,
  type AutomaticReviewScope,
} from "@/lib/review/automatic-request";
import { db } from "./client";
import {
  chats,
  chatMessages,
  prReviewRuns,
  sessions,
  type NewChat,
  type NewChatMessage,
  type NewPrReviewRunRow,
  type NewSession,
} from "./schema";

type ReviewAdmissionTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type ReviewSetup = {
  session: NewSession;
  chat: Pick<NewChat, "id" | "title" | "modelId">;
  review: Omit<NewPrReviewRunRow, "id" | "createdAt" | "sessionId" | "chatId">;
  initialMessage: Pick<NewChatMessage, "id" | "parts">;
};

/** The shared transaction lock serializes only the billed payer + repo + PR.
 * It is released on commit/rollback, before any GitHub call or workflow start.
 * A hash collision can only serialize unrelated work; the exact WHERE clause
 * always isolates the actual payer, repository, PR and head.
 */
export async function lockReviewAdmissionScope(
  tx: ReviewAdmissionTx,
  scope: AutomaticReviewScope,
) {
  const key = "entry-pr-review-setup:" + automaticScopeKey(scope);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`,
  );
}

export async function findReviewAdmissionConflict(
  tx: ReviewAdmissionTx,
  scope: AutomaticReviewScope & { headSha: string },
  mode: "same_head" | "automatic",
) {
  const active = and(
    inArray(prReviewRuns.status, ["queued", "running"]),
    ne(prReviewRuns.headSha, "issue"),
  );
  const sameHead = sql`lower(${prReviewRuns.headSha}) = ${scope.headSha.toLowerCase()}`;
  const completedHead = and(eq(prReviewRuns.status, "completed"), sameHead);
  // Automatic's preliminary lookup skips completed heads. Recheck at the
  // shared lock in case a manual/mention completed meanwhile. Manual still
  // intentionally permits reruns after terminal review.
  const [row] = await tx
    .select({
      id: prReviewRuns.id,
      status: prReviewRuns.status,
      // Do not expose malformed legacy cross-payer or unlinked chat IDs.
      chatId: chats.id,
      sessionId: sessions.id,
      headSha: prReviewRuns.headSha,
    })
    .from(prReviewRuns)
    .leftJoin(
      sessions,
      and(
        eq(sessions.id, prReviewRuns.sessionId),
        eq(sessions.userId, prReviewRuns.userId),
        eq(sessions.kind, "pr_review"),
      ),
    )
    .leftJoin(
      chats,
      and(eq(chats.id, prReviewRuns.chatId), eq(chats.sessionId, sessions.id)),
    )
    .where(
      and(
        eq(prReviewRuns.userId, scope.userId),
        sql`lower(${prReviewRuns.repoOwner}) = ${scope.repoOwner.toLowerCase()}`,
        sql`lower(${prReviewRuns.repoName}) = ${scope.repoName.toLowerCase()}`,
        eq(prReviewRuns.prNumber, scope.prNumber),
        mode === "same_head"
          ? and(active, sameHead)
          : or(active, completedHead),
      ),
    )
    .orderBy(desc(prReviewRuns.createdAt))
    .limit(1);
  return row;
}

/** No queued review is observable without its exact session, chat and prompt.
 * Caller owns the scope transaction lock, and automatic caller also verifies
 * the durable receipt claim before inserting.
 */
export async function insertReviewSetup(
  tx: ReviewAdmissionTx,
  setup: ReviewSetup,
) {
  const { session, chat, review, initialMessage } = setup;
  if (
    session.userId !== review.userId ||
    session.kind !== "pr_review" ||
    session.readOnlyGithub !== true ||
    session.status !== "running" ||
    session.repoOwner?.toLowerCase() !== review.repoOwner.toLowerCase() ||
    session.repoName?.toLowerCase() !== review.repoName.toLowerCase() ||
    session.prNumber !== review.prNumber ||
    review.status !== "queued"
  )
    throw new Error("Review setup does not match its scope");
  const [sessionRecord] = await tx.insert(sessions).values(session).returning();
  if (!sessionRecord) throw new Error("Failed to create review session");
  const [chatRecord] = await tx
    .insert(chats)
    .values({
      ...chat,
      sessionId: sessionRecord.id,
      status: "queued",
      runStatusUpdatedAt: new Date(),
    })
    .returning();
  if (!chatRecord) throw new Error("Failed to create review chat");
  const [runRecord] = await tx
    .insert(prReviewRuns)
    .values({
      ...review,
      id: `prev_${nanoid(12)}`,
      sessionId: sessionRecord.id,
      chatId: chatRecord.id,
    })
    .returning();
  if (!runRecord) throw new Error("Failed to create review run");
  await tx
    .insert(chatMessages)
    .values({ ...initialMessage, chatId: chatRecord.id, role: "user" });
  return { kind: "created" as const, sessionRecord, chatRecord, runRecord };
}

/** Manual PR review of one exact head may rerun after terminal work but cannot
 * race another active review. Mentions remain independent explicit tasks
 * (e.g. issue-only or custom instructions), not silently deduplicated.
 */
export async function createStandalonePrReviewSetup(setup: ReviewSetup) {
  return db.transaction(async (tx) => {
    await lockReviewAdmissionScope(tx, setup.review);
    if (setup.review.triggerType === "manual") {
      const active = await findReviewAdmissionConflict(
        tx,
        setup.review,
        "same_head",
      );
      if (active)
        return { kind: "active" as const, run: active, sameHead: true };
    }
    return insertReviewSetup(tx, setup);
  });
}
