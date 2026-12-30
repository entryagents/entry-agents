import "server-only";
import { and, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import {
  chats,
  sessions,
  chatMessages,
  users,
  snapPilotConsents,
  snapSponsorBudgets,
  snapRuntimeDispatches,
} from "@/lib/db/schema";
import { buildSnapRequest, type ShadowState } from "./snap-decision";
import {
  SNAP_PILOT_CONSENT,
  SNAP_TRAINING_CONSENT,
  SNAP_PILOT_BUDGET_ID,
  SNAP_PILOT_MAX_ATTEMPTS,
  SNAP_PILOT_RESERVE_MICROS,
  getSnapPilotConfig,
  type SnapPilotConfig,
} from "./snap-runtime-config";
import { readSnapPilotReceipt } from "./snap-runtime-receipt";

export interface SnapPilotTurn {
  userId: string;
  sessionId: string;
  chatId: string;
  userMessageId: string;
  assistantMessageId: string;
  workflowRunId: string;
  baselineModelId: string;
}
export type SnapClaim = {
  operationId: string;
  requestBody: string;
  userId: string;
  status: "dispatching" | "preflight_failed";
};

export async function getSnapPilotConsent(userId: string): Promise<boolean> {
  const [row] = await db
    .select({
      enabled: snapPilotConsents.enabled,
      revision: snapPilotConsents.revision,
    })
    .from(snapPilotConsents)
    .where(eq(snapPilotConsents.userId, userId))
    .limit(1);
  return row?.enabled === true && row.revision === SNAP_PILOT_CONSENT;
}

/** Read-only UI hint, never authority to dispatch. Only the configured
 * opted-in owner can see an Auto preview; exhausted/stale sponsor config
 * hides it. Actual native claim rechecks admin, consent and active turn. */
export async function getSnapPilotPreviewAvailability(
  userId: string,
): Promise<boolean> {
  const config = getSnapPilotConfig();
  if (!config || config.ownerId !== userId) return false;
  const [consent] = await db
    .select({
      admin: users.isAdmin,
      enabled: snapPilotConsents.enabled,
      revision: snapPilotConsents.revision,
    })
    .from(snapPilotConsents)
    .innerJoin(users, eq(users.id, snapPilotConsents.userId))
    .where(eq(snapPilotConsents.userId, userId))
    .limit(1);
  if (
    !consent?.admin ||
    !consent.enabled ||
    consent.revision !== SNAP_PILOT_CONSENT
  )
    return false;
  const [budget] = await db
    .select()
    .from(snapSponsorBudgets)
    .where(eq(snapSponsorBudgets.id, SNAP_PILOT_BUDGET_ID))
    .limit(1);
  return (
    !budget ||
    (budget.capMicros === config.capMicros &&
      budget.dispatchCount < SNAP_PILOT_MAX_ATTEMPTS &&
      budget.accountedMicros + SNAP_PILOT_RESERVE_MICROS <= budget.capMicros)
  );
}

/** Authenticated self-consent only. Operator enablement and admin status
 * are independently revalidated by the paid-durable claim below. */
export async function setSnapPilotConsent(
  userId: string,
  enabled: boolean,
): Promise<boolean> {
  const config = getSnapPilotConfig();
  return db.transaction(async (tx) => {
    const [user] = await tx
      .select({ admin: users.isAdmin })
      .from(users)
      .where(eq(users.id, userId))
      .for("update");
    if (!user || (enabled && (!user.admin || config?.ownerId !== userId)))
      return false;
    await tx
      .insert(snapPilotConsents)
      .values({
        userId,
        enabled,
        revision: SNAP_PILOT_CONSENT,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: snapPilotConsents.userId,
        set: { enabled, revision: SNAP_PILOT_CONSENT, updatedAt: new Date() },
      });
    return true;
  });
}

/** Fast read before free catalog preflight. Not an authorization to spend. */
export async function mayPreflightSnapPilot(
  turn: SnapPilotTurn,
): Promise<boolean> {
  const config = getSnapPilotConfig();
  if (!config || config.ownerId !== turn.userId) return false;
  const [consent] = await db
    .select({
      enabled: snapPilotConsents.enabled,
      revision: snapPilotConsents.revision,
      admin: users.isAdmin,
    })
    .from(snapPilotConsents)
    .innerJoin(users, eq(users.id, snapPilotConsents.userId))
    .where(eq(snapPilotConsents.userId, turn.userId))
    .limit(1);
  if (
    !consent?.enabled ||
    !consent.admin ||
    consent.revision !== SNAP_PILOT_CONSENT
  )
    return false;
  const [active] = await db
    .select({ id: chats.id })
    .from(chats)
    .innerJoin(sessions, eq(sessions.id, chats.sessionId))
    .innerJoin(
      chatMessages,
      and(
        eq(chatMessages.chatId, chats.id),
        eq(chatMessages.id, turn.userMessageId),
        eq(chatMessages.role, "user"),
      ),
    )
    .where(
      and(
        eq(chats.id, turn.chatId),
        eq(sessions.id, turn.sessionId),
        eq(sessions.userId, turn.userId),
        eq(sessions.kind, "interactive"),
        eq(chats.activeStreamId, turn.workflowRunId),
        eq(chats.status, "running"),
        sql`${chats.activeAssistantIdentity}->>'workflowRunId' = ${turn.workflowRunId}`,
        sql`${chats.activeAssistantIdentity}->>'assistantMessageId' = ${turn.assistantMessageId}`,
      ),
    )
    .limit(1);
  if (!active) return false;
  const [budget] = await db
    .select()
    .from(snapSponsorBudgets)
    .where(eq(snapSponsorBudgets.id, SNAP_PILOT_BUDGET_ID))
    .limit(1);
  if (
    budget &&
    (budget.capMicros !== config.capMicros ||
      budget.dispatchCount >= SNAP_PILOT_MAX_ATTEMPTS ||
      budget.accountedMicros + SNAP_PILOT_RESERVE_MICROS > budget.capMicros)
  )
    return false;
  const [duplicate] = await db
    .select({ id: snapRuntimeDispatches.operationId })
    .from(snapRuntimeDispatches)
    .where(
      and(
        eq(snapRuntimeDispatches.userId, turn.userId),
        eq(snapRuntimeDispatches.chatId, turn.chatId),
        eq(snapRuntimeDispatches.userMessageId, turn.userMessageId),
      ),
    )
    .limit(1);
  return !duplicate;
}

/** The exact immutable request and whole sponsor reservation are committed
 * in one transaction. The winner alone receives the dispatch permit. A
 * duplicate, lost claim acknowledgement or replay can NEVER post again. */
export async function claimSnapRuntimeDispatch(
  turn: SnapPilotTurn,
  state: ShadowState,
  preflightVerified: boolean,
  expectedConfig: SnapPilotConfig,
): Promise<SnapClaim | null> {
  const config = getSnapPilotConfig();
  if (
    !config ||
    config.ownerId !== turn.userId ||
    config.ownerId !== expectedConfig.ownerId ||
    config.capMicros !== expectedConfig.capMicros ||
    config.apiKey !== expectedConfig.apiKey ||
    !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(turn.baselineModelId) ||
    /\s/.test(turn.baselineModelId)
  )
    return null;
  // No approvedSummary argument, therefore no user text can enter requestBody.
  const requestBody = JSON.stringify(buildSnapRequest(state));
  if (Buffer.byteLength(requestBody) > 8192) return null;
  return db.transaction(async (tx) => {
    // Lock owner first, same as consent mutation, then the active chat and
    // global sponsor row. No external call is made while holding DB locks.
    const [owner] = await tx
      .select({ admin: users.isAdmin })
      .from(users)
      .where(eq(users.id, turn.userId))
      .for("update");
    if (!owner?.admin) return null;
    const [consent] = await tx
      .select({
        enabled: snapPilotConsents.enabled,
        revision: snapPilotConsents.revision,
        trainingRevision: snapPilotConsents.trainingRevision,
      })
      .from(snapPilotConsents)
      .where(eq(snapPilotConsents.userId, turn.userId))
      .for("update");
    if (!consent?.enabled || consent.revision !== SNAP_PILOT_CONSENT)
      return null;
    const [active] = await tx
      .select({ id: chats.id })
      .from(chats)
      .innerJoin(sessions, eq(sessions.id, chats.sessionId))
      .innerJoin(
        chatMessages,
        and(
          eq(chatMessages.chatId, chats.id),
          eq(chatMessages.id, turn.userMessageId),
          eq(chatMessages.role, "user"),
        ),
      )
      .where(
        and(
          eq(chats.id, turn.chatId),
          eq(sessions.id, turn.sessionId),
          eq(sessions.userId, turn.userId),
          eq(sessions.kind, "interactive"),
          eq(chats.activeStreamId, turn.workflowRunId),
          eq(chats.status, "running"),
          sql`${chats.activeAssistantIdentity}->>'workflowRunId' = ${turn.workflowRunId}`,
          sql`${chats.activeAssistantIdentity}->>'assistantMessageId' = ${turn.assistantMessageId}`,
        ),
      )
      .for("update", { of: chats })
      .limit(1);
    if (!active) return null;
    await tx
      .insert(snapSponsorBudgets)
      .values({ id: SNAP_PILOT_BUDGET_ID, capMicros: config.capMicros })
      .onConflictDoNothing();
    const [budget] = await tx
      .select()
      .from(snapSponsorBudgets)
      .where(eq(snapSponsorBudgets.id, SNAP_PILOT_BUDGET_ID))
      .for("update");
    // Configuration cannot reset, increase, or re-key this lifetime cap.
    if (
      !budget ||
      budget.capMicros !== config.capMicros ||
      budget.dispatchCount >= SNAP_PILOT_MAX_ATTEMPTS ||
      budget.accountedMicros + SNAP_PILOT_RESERVE_MICROS > budget.capMicros
    )
      return null;
    const operationId = nanoid();
    const status = preflightVerified ? "dispatching" : "preflight_failed";
    const amount = preflightVerified ? SNAP_PILOT_RESERVE_MICROS : 0;
    const [inserted] = await tx
      .insert(snapRuntimeDispatches)
      .values({
        operationId,
        userId: turn.userId,
        sessionId: turn.sessionId,
        chatId: turn.chatId,
        userMessageId: turn.userMessageId,
        assistantMessageId: turn.assistantMessageId,
        originWorkflowRunId: turn.workflowRunId,
        baselineModelId: turn.baselineModelId,
        consentRevision: SNAP_PILOT_CONSENT,
        requestBody,
        status,
        trainingEligible:
          preflightVerified &&
          consent.trainingRevision === SNAP_TRAINING_CONSENT,
        trainingRevision:
          preflightVerified &&
          consent.trainingRevision === SNAP_TRAINING_CONSENT
            ? SNAP_TRAINING_CONSENT
            : null,
        accountedMicros: amount,
        fallbackReason: preflightVerified
          ? "dispatch_unconfirmed"
          : "preflight_unavailable",
      })
      .onConflictDoNothing()
      .returning({ id: snapRuntimeDispatches.operationId });
    if (!inserted) return null;
    await tx
      .update(snapSponsorBudgets)
      .set({
        accountedMicros: budget.accountedMicros + amount,
        dispatchCount: budget.dispatchCount + 1,
      })
      .where(eq(snapSponsorBudgets.id, SNAP_PILOT_BUDGET_ID));
    return { operationId, requestBody, userId: turn.userId, status };
  });
}

/** A valid receipt may settle even after revocation or configuration change:
 * it accounts an already dispatched provider operation, not a new dispatch.
 * Invalid, lost or duplicate receipts retain the full sponsor reserve. */
export async function settleSnapRuntimeDispatch(
  claim: SnapClaim,
  rawResponse: unknown,
): Promise<boolean> {
  if (claim.status !== "dispatching") return false;
  const receipt = readSnapPilotReceipt(rawResponse);
  if (!receipt) return false;
  return db.transaction(async (tx) => {
    const [budget] = await tx
      .select()
      .from(snapSponsorBudgets)
      .where(eq(snapSponsorBudgets.id, SNAP_PILOT_BUDGET_ID))
      .for("update");
    if (!budget || budget.accountedMicros < SNAP_PILOT_RESERVE_MICROS)
      return false;
    const [updated] = await tx
      .update(snapRuntimeDispatches)
      .set({
        status: "settled",
        receiptId: receipt.requestId,
        accountedMicros: receipt.accountedMicros,
        inputTokens: receipt.inputTokens,
        result: receipt,
        fallbackReason: receipt.fallbackReason,
      })
      .where(
        and(
          eq(snapRuntimeDispatches.operationId, claim.operationId),
          eq(snapRuntimeDispatches.userId, claim.userId),
          eq(snapRuntimeDispatches.status, "dispatching"),
          eq(snapRuntimeDispatches.requestBody, claim.requestBody),
        ),
      )
      .returning({ id: snapRuntimeDispatches.operationId });
    if (!updated) return false;
    await tx
      .update(snapSponsorBudgets)
      .set({
        accountedMicros:
          budget.accountedMicros -
          SNAP_PILOT_RESERVE_MICROS +
          receipt.accountedMicros,
      })
      .where(eq(snapSponsorBudgets.id, SNAP_PILOT_BUDGET_ID));
    return true;
  });
}

export async function markSnapRuntimeUnknown(claim: SnapClaim): Promise<void> {
  if (claim.status !== "dispatching") return;
  await db
    .update(snapRuntimeDispatches)
    .set({ status: "unknown", fallbackReason: "transport_uncertain" })
    .where(
      and(
        eq(snapRuntimeDispatches.operationId, claim.operationId),
        eq(snapRuntimeDispatches.userId, claim.userId),
        eq(snapRuntimeDispatches.status, "dispatching"),
        eq(snapRuntimeDispatches.requestBody, claim.requestBody),
      ),
    );
}

/** Remove operational request/result data after 30 days, preserving the
 * replay fence and accounted sponsor spend. Source deletion cascades rows
 * but cannot refund the global sponsor lifetime counter. */
export async function pruneExpiredSnapPilotData(): Promise<number> {
  const rows = await db.execute<{ count: number }>(sql`
    WITH changed AS (
      UPDATE snap_runtime_dispatches SET request_body=NULL,result=NULL,training_eligible=false,training_revision=NULL,execution_observation=NULL
      WHERE operation_id IN (
        SELECT operation_id FROM snap_runtime_dispatches
        WHERE expires_at<=now() AND (request_body IS NOT NULL OR result IS NOT NULL)
        ORDER BY expires_at LIMIT 10000
      ) RETURNING 1
    ) SELECT count(*)::integer AS count FROM changed
  `);
  return Number(rows[0]?.count ?? 0);
}
