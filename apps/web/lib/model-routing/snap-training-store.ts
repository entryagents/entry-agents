import "server-only";
import { and, eq, gt, sql, asc, isNull } from "drizzle-orm";
import { db } from "@/lib/db/client";
import {
  snapPilotConsents,
  snapRuntimeDispatches,
  users,
} from "@/lib/db/schema";
import {
  SNAP_PILOT_CONSENT,
  SNAP_TRAINING_CONSENT,
  getSnapPilotConfig,
} from "./snap-runtime-config";
import { buildSnapRequest, type ShadowState } from "./snap-decision";
import { readSnapPilotReceipt } from "./snap-runtime-receipt";
import {
  validateSnapExecutionObservation,
  type SnapExecutionObservation,
} from "./snap-training-execution";

export async function getOwnSnapTrainingStatus(userId: string) {
  const [row] = await db
    .select({
      admin: users.isAdmin,
      trainingRevision: snapPilotConsents.trainingRevision,
    })
    .from(users)
    .leftJoin(snapPilotConsents, eq(users.id, snapPilotConsents.userId))
    .where(eq(users.id, userId))
    .limit(1);
  const enabled = row?.trainingRevision === SNAP_TRAINING_CONSENT;
  const available =
    row?.admin === true && getSnapPilotConfig()?.ownerId === userId;
  return available || enabled ? { enabled, available } : null;
}

// Serializes with native durable claim (same user lock). Revoking clears all
// past eligibility; a later opt-in never marks existing decisions eligible.
export async function setOwnSnapTrainingConsent(
  userId: string,
  enabled: boolean,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ admin: users.isAdmin })
      .from(users)
      .where(eq(users.id, userId))
      .for("update");
    if (
      !owner ||
      (enabled && (!owner.admin || getSnapPilotConfig()?.ownerId !== userId))
    )
      return false;
    const [existing] = await tx
      .select({ revision: snapPilotConsents.trainingRevision })
      .from(snapPilotConsents)
      .where(eq(snapPilotConsents.userId, userId))
      .for("update");
    if (!enabled && existing?.revision !== SNAP_TRAINING_CONSENT) return false;
    await tx
      .insert(snapPilotConsents)
      .values({
        userId,
        revision: SNAP_PILOT_CONSENT,
        enabled: false,
        trainingRevision: enabled ? SNAP_TRAINING_CONSENT : null,
      })
      .onConflictDoUpdate({
        target: snapPilotConsents.userId,
        set: { trainingRevision: enabled ? SNAP_TRAINING_CONSENT : null },
      });
    if (!enabled)
      await tx
        .update(snapRuntimeDispatches)
        .set({
          trainingEligible: false,
          trainingRevision: null,
          executionObservation: null,
        })
        .where(
          and(
            eq(snapRuntimeDispatches.userId, userId),
            eq(snapRuntimeDispatches.trainingEligible, true),
          ),
        );
    return true;
  });
}

/** One best-effort immutable terminal observation, no full message reads.
 * The owner lock serializes with training opt-in/revocation and durable claim.
 * The exact settled native origin must still be eligible and unexpired. */
export async function recordOwnSnapExecutionObservation(input: {
  userId: string;
  sessionId: string;
  chatId: string;
  userMessageId: string;
  assistantMessageId: string;
  workflowRunId: string;
  observation: SnapExecutionObservation;
}): Promise<boolean> {
  if (getSnapPilotConfig()?.ownerId !== input.userId) return false;
  const observation = validateSnapExecutionObservation(input.observation);
  if (!observation || Buffer.byteLength(JSON.stringify(observation)) > 14000)
    return false;
  return db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ admin: users.isAdmin })
      .from(users)
      .where(eq(users.id, input.userId))
      .for("update");
    if (!owner?.admin || getSnapPilotConfig()?.ownerId !== input.userId)
      return false;
    const [consent] = await tx
      .select({ revision: snapPilotConsents.trainingRevision })
      .from(snapPilotConsents)
      .where(eq(snapPilotConsents.userId, input.userId))
      .limit(1);
    if (consent?.revision !== SNAP_TRAINING_CONSENT) return false;
    const [written] = await tx
      .update(snapRuntimeDispatches)
      .set({ executionObservation: observation })
      .where(
        and(
          eq(snapRuntimeDispatches.userId, input.userId),
          eq(snapRuntimeDispatches.sessionId, input.sessionId),
          eq(snapRuntimeDispatches.chatId, input.chatId),
          eq(snapRuntimeDispatches.userMessageId, input.userMessageId),
          eq(
            snapRuntimeDispatches.assistantMessageId,
            input.assistantMessageId,
          ),
          eq(snapRuntimeDispatches.originWorkflowRunId, input.workflowRunId),
          eq(snapRuntimeDispatches.trainingEligible, true),
          eq(snapRuntimeDispatches.trainingRevision, SNAP_TRAINING_CONSENT),
          eq(snapRuntimeDispatches.status, "settled"),
          gt(snapRuntimeDispatches.expiresAt, sql`now()`),
          isNull(snapRuntimeDispatches.executionObservation),
        ),
      )
      .returning({ id: snapRuntimeDispatches.operationId });
    return Boolean(written);
  });
}

const PAGE_SIZE = 10;
// Export actual settled receipts only. Canonical reconstruction is a second
// fail-closed privacy guard: no approved-summary argument or arbitrary text.
// This data is teacher predictions, NOT verified task completion or labels.
export async function exportOwnSnapTrainingPage(userId: string, page: number) {
  if (
    !Number.isInteger(page) ||
    page < 0 ||
    page >= 10 ||
    getSnapPilotConfig()?.ownerId !== userId
  )
    return null;
  return db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ admin: users.isAdmin })
      .from(users)
      .where(eq(users.id, userId))
      .for("update");
    if (!owner?.admin || getSnapPilotConfig()?.ownerId !== userId) return null;
    const [consent] = await tx
      .select({ revision: snapPilotConsents.trainingRevision })
      .from(snapPilotConsents)
      .where(eq(snapPilotConsents.userId, userId))
      .limit(1);
    if (consent?.revision !== SNAP_TRAINING_CONSENT) return null;
    const rows = await tx
      .select({
        requestBody: snapRuntimeDispatches.requestBody,
        result: snapRuntimeDispatches.result,
        baselineModelId: snapRuntimeDispatches.baselineModelId,
        receiptId: snapRuntimeDispatches.receiptId,
        accountedMicros: snapRuntimeDispatches.accountedMicros,
        inputTokens: snapRuntimeDispatches.inputTokens,
        executionObservation: snapRuntimeDispatches.executionObservation,
      })
      .from(snapRuntimeDispatches)
      .where(
        and(
          eq(snapRuntimeDispatches.userId, userId),
          eq(snapRuntimeDispatches.trainingEligible, true),
          eq(snapRuntimeDispatches.trainingRevision, SNAP_TRAINING_CONSENT),
          eq(snapRuntimeDispatches.status, "settled"),
          gt(snapRuntimeDispatches.expiresAt, sql`now()`),
        ),
      )
      .orderBy(
        asc(snapRuntimeDispatches.createdAt),
        asc(snapRuntimeDispatches.operationId),
      )
      .limit(PAGE_SIZE + 1)
      .offset(page * PAGE_SIZE);
    const records = rows.slice(0, PAGE_SIZE).flatMap((row) => {
      try {
        if (
          !row.requestBody ||
          !row.result ||
          Buffer.byteLength(row.requestBody) > 8192 ||
          !row.receiptId ||
          !row.inputTokens ||
          !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(row.baselineModelId)
        )
          return [];
        const persisted = JSON.parse(row.requestBody);
        const canonical = buildSnapRequest(
          JSON.parse(persisted.state) as ShadowState,
        );
        if (JSON.stringify(canonical) !== row.requestBody) return [];
        if (
          row.result.requestId !== row.receiptId ||
          row.result.inputTokens !== row.inputTokens ||
          row.result.accountedMicros !== row.accountedMicros
        )
          return [];
        const receipt = readSnapPilotReceipt({
          model: canonical.model,
          gateway: {
            request_id: row.receiptId,
            cost_basis: "known_input_tokens",
            estimated_cost_usd: row.accountedMicros / 1e6,
          },
          usage: { input_tokens: row.inputTokens, output_tokens: 0 },
          answers: row.result.answers,
        });
        if (
          !receipt ||
          receipt.fallbackReason !== row.result.fallbackReason ||
          JSON.stringify(receipt.labels) !== JSON.stringify(row.result.labels)
        )
          return [];
        return [
          {
            request: canonical,
            decision: {
              answers: receipt.answers,
              labels: receipt.labels,
              fallbackReason: receipt.fallbackReason,
            },
            admittedModelId: row.baselineModelId,
            evidence: {
              source: "native_shadow_prediction",
              outcome: "not_verified",
              execution: validateSnapExecutionObservation(
                row.executionObservation,
              ),
              inputTokens: row.inputTokens,
              sponsoredCostMicros: row.accountedMicros,
            },
          },
        ];
      } catch {
        return [];
      }
    });
    return {
      revision: SNAP_TRAINING_CONSENT,
      page,
      nextPage: rows.length > PAGE_SIZE && page < 9 ? page + 1 : null,
      records,
    };
  });
}
