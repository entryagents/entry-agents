import "server-only";
import { createHash } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import {
  imageGenerationAttempts as attempts,
  billingUsageEvents,
  creditTransactions,
  usageEvents,
  users,
} from "@/lib/db/schema";
import { prepareLots, spendFromLots } from "@/lib/billing/credit-lots";
import {
  isImageArtifactPointer,
  type ImageArtifactPointer,
} from "./image-artifacts";

export interface ImageDispatchIdentity {
  userId: string;
  sessionId: string;
  chatId: string;
  workflowRunId: string;
  messageId: string;
  toolCallId: string;
}

export function imageOperationId(identity: ImageDispatchIdentity): string {
  // Hash every identity field (including owner), not just provider-controlled
  // tool-call id. A duplicate durable execution gets exactly the same key.
  return createHash("sha256")
    .update(
      JSON.stringify([
        "entry-image-v1",
        identity.userId,
        identity.sessionId,
        identity.chatId,
        identity.workflowRunId,
        identity.messageId,
        identity.toolCallId,
      ]),
    )
    .digest("hex");
}

export type ImageClaim = Omit<ImageDispatchIdentity, "toolCallId"> & {
  id: string;
  modelId: string;
  provider: string;
  priceMicros: number;
};

// Unresolved claims remain held until exact receipt or proof of no dispatch.
// Timeouts and lost acknowledgements cannot authorize a second charge.

export async function claimImageDispatch(
  identity: ImageDispatchIdentity,
  model: {
    id: string;
    provider: string;
    costMicros: number;
  },
  enforceCreditBlock: boolean,
): Promise<ImageClaim | null> {
  if (
    !identity.toolCallId ||
    identity.toolCallId.length > 512 ||
    !Number.isSafeInteger(model.costMicros) ||
    model.costMicros <= 0 ||
    model.costMicros > 100_000_000
  )
    return null;
  const { toolCallId: _, ...scope } = identity;
  const claim: ImageClaim = {
    ...scope,
    id: imageOperationId(identity),
    modelId: model.id,
    provider: model.provider,
    priceMicros: model.costMicros,
  };
  return db.transaction(async (tx) => {
    // Same owner-first lock as every ledger transaction.
    const prepared = await prepareLots(tx, identity.userId);
    const [current] = await tx
      .select({ admin: users.isAdmin, accrued: users.billingAccruedMicros })
      .from(users)
      .where(eq(users.id, identity.userId));
    if (!current || (!enforceCreditBlock && !current.admin)) return null;
    const [duplicate] = await tx
      .select({ id: attempts.id })
      .from(attempts)
      .where(eq(attempts.id, claim.id))
      .limit(1);
    if (duplicate) return null;
    // A new tool id is not permission to repeat an uncertain dispatch
    // within the same assistant turn. Parallel calls are serialized.
    const [uncertain] = await tx
      .select({ id: attempts.id })
      .from(attempts)
      .where(
        and(
          eq(attempts.userId, identity.userId),
          eq(attempts.messageId, identity.messageId),
          eq(attempts.chatId, identity.chatId),
          inArray(attempts.status, ["claimed", "unknown", "verified"]),
        ),
      )
      .limit(1);
    if (uncertain) return null;
    const [pending] = await tx
      .select({
        sum: sql<number>`coalesce(sum(${attempts.priceMicros}),0)::double precision`,
      })
      .from(attempts)
      .where(
        and(
          eq(attempts.userId, identity.userId),
          inArray(attempts.status, ["claimed", "unknown", "verified"]),
        ),
      );
    if (
      enforceCreditBlock &&
      prepared.balanceCents * 10_000 - current.accrued - (pending?.sum ?? 0) <
        claim.priceMicros
    )
      return null;
    const [inserted] = await tx
      .insert(attempts)
      .values({ ...claim, status: "claimed" })
      .onConflictDoNothing()
      .returning({ id: attempts.id });
    return inserted ? claim : null;
  });
}

export async function markImageDispatchUnknown(
  claim: ImageClaim,
): Promise<void> {
  await db
    .update(attempts)
    .set({ status: "unknown" })
    .where(
      and(
        eq(attempts.id, claim.id),
        eq(attempts.userId, claim.userId),
        eq(attempts.status, "claimed"),
      ),
    );
}

/** Record a financial receipt independently of wallet settlement. If
 * the process dies or its balance changed, verified provider success must
 * not collapse into an unconfirmed dispatch. No image bytes or prompt stored.
 */
export async function markImageReceiptVerified(
  claim: ImageClaim,
  receiptId: string,
): Promise<boolean> {
  if (!/^[a-zA-Z0-9_.:-]{16,128}$/.test(receiptId)) return false;
  return db.transaction(async (tx) => {
    await prepareLots(tx, claim.userId);
    const [row] = await tx
      .select()
      .from(attempts)
      .where(and(eq(attempts.id, claim.id), eq(attempts.userId, claim.userId)))
      .for("update");
    if (
      !row ||
      row.priceMicros !== claim.priceMicros ||
      row.modelId !== claim.modelId ||
      row.chatId !== claim.chatId ||
      row.sessionId !== claim.sessionId ||
      row.workflowRunId !== claim.workflowRunId ||
      row.messageId !== claim.messageId ||
      row.provider !== claim.provider
    )
      return false;
    if (row.status === "verified" || row.status === "settled")
      return row.gatewayReceiptId === receiptId;
    if (row.status !== "claimed" && row.status !== "unknown") return false;
    await tx
      .update(attempts)
      .set({ status: "verified", gatewayReceiptId: receiptId })
      .where(eq(attempts.id, row.id));
    return true;
  });
}

/** Persist the exact private object candidate before an object write.
 * An existing different pointer is never overwritten. */
export async function attachImageArtifactCandidate(
  claim: ImageClaim,
  receiptId: string,
  pointer: ImageArtifactPointer,
): Promise<boolean> {
  const scope = { userId: claim.userId, operationId: claim.id };
  if (!isImageArtifactPointer(scope, pointer)) return false;
  return db.transaction(async (tx) => {
    await prepareLots(tx, claim.userId);
    const [row] = await tx
      .select()
      .from(attempts)
      .where(and(eq(attempts.id, claim.id), eq(attempts.userId, claim.userId)))
      .for("update");
    if (
      !row ||
      row.gatewayReceiptId !== receiptId ||
      (row.status !== "verified" && row.status !== "settled")
    )
      return false;
    if (row.artifactKey !== null)
      return (
        row.artifactKey === pointer.key &&
        row.artifactSha256 === pointer.sha256 &&
        row.artifactBytes === pointer.bytes
      );
    if (row.status !== "verified") return false;
    await tx
      .update(attempts)
      .set({
        artifactKey: pointer.key,
        artifactSha256: pointer.sha256,
        artifactBytes: pointer.bytes,
      })
      .where(eq(attempts.id, row.id));
    return true;
  });
}

/** Only the storage adapter's exact authenticated readback can mark the
 * candidate usable. This is distinct from having a candidate or receipt. */
export async function confirmImageArtifact(
  claim: ImageClaim,
  receiptId: string,
  pointer: ImageArtifactPointer,
): Promise<boolean> {
  if (
    !isImageArtifactPointer(
      { userId: claim.userId, operationId: claim.id },
      pointer,
    )
  )
    return false;
  return db.transaction(async (tx) => {
    await prepareLots(tx, claim.userId);
    const [row] = await tx
      .select()
      .from(attempts)
      .where(and(eq(attempts.id, claim.id), eq(attempts.userId, claim.userId)))
      .for("update");
    if (
      !row ||
      row.gatewayReceiptId !== receiptId ||
      row.artifactKey !== pointer.key ||
      row.artifactSha256 !== pointer.sha256 ||
      row.artifactBytes !== pointer.bytes ||
      !["verified", "settled"].includes(row.status)
    )
      return false;
    if (row.artifactVerifiedAt) return true;
    if (row.status !== "verified") return false;
    await tx
      .update(attempts)
      .set({ artifactVerifiedAt: new Date() })
      .where(eq(attempts.id, row.id));
    return true;
  });
}

export async function getOwnedSettledImageArtifact(
  userId: string,
  id: string,
): Promise<{
  sessionId: string;
  chatId: string;
  pointer: ImageArtifactPointer;
} | null> {
  if (!/^[a-f0-9]{64}$/.test(id)) return null;
  const [row] = await db
    .select({
      sessionId: attempts.sessionId,
      chatId: attempts.chatId,
      key: attempts.artifactKey,
      sha256: attempts.artifactSha256,
      bytes: attempts.artifactBytes,
    })
    .from(attempts)
    .where(
      and(
        eq(attempts.id, id),
        eq(attempts.userId, userId),
        eq(attempts.status, "settled"),
      ),
    )
    .limit(1);
  if (!row || !row.key || !row.sha256 || row.bytes === null) return null;
  const pointer = { key: row.key, sha256: row.sha256, bytes: row.bytes };
  return isImageArtifactPointer({ userId, operationId: id }, pointer)
    ? { sessionId: row.sessionId, chatId: row.chatId, pointer }
    : null;
}

/** Read-only reconciliation of a lost settlement acknowledgement from the
 * current invocation, which already holds the exact verified provider receipt
 * and authenticated R2 readback. The atomic ledger transaction must have
 * published all three records. This is not a claim or authorization to
 * dispatch or spend, and does not recover a new tool invocation. */
export async function readSettledImageDispatch(
  claim: ImageClaim,
  receiptId: string,
  receiptMicros: number,
  pointer: ImageArtifactPointer,
): Promise<{ balanceCents: number; duplicate: true } | null> {
  if (
    !/^[a-zA-Z0-9_.:-]{16,128}$/.test(receiptId) ||
    !Number.isSafeInteger(receiptMicros) ||
    receiptMicros <= 0 ||
    receiptMicros !== claim.priceMicros ||
    !isImageArtifactPointer(
      { userId: claim.userId, operationId: claim.id },
      pointer,
    )
  )
    return null;
  const reference = `image:${claim.id}`;
  const [row] = await db
    .select({ balanceCents: users.creditBalanceCents })
    .from(attempts)
    .innerJoin(users, eq(users.id, attempts.userId))
    .innerJoin(
      billingUsageEvents,
      and(
        eq(billingUsageEvents.userId, attempts.userId),
        eq(billingUsageEvents.reference, reference),
        eq(billingUsageEvents.modelId, claim.modelId),
        eq(billingUsageEvents.costMicros, receiptMicros),
      ),
    )
    .innerJoin(
      usageEvents,
      and(
        eq(usageEvents.id, reference),
        eq(usageEvents.userId, attempts.userId),
        eq(usageEvents.source, "web"),
        eq(usageEvents.agentType, "image"),
        eq(usageEvents.provider, claim.provider),
        eq(usageEvents.modelId, claim.modelId),
        // Cost telemetry uses a PostgreSQL real (float4) column. Compare
        // to the same stored representation, not a reconstructed integer.
        eq(usageEvents.costUsd, sql`${receiptMicros / 1_000_000}::real`),
        eq(usageEvents.inputTokens, 0),
        eq(usageEvents.cachedInputTokens, 0),
        isNull(usageEvents.cacheWriteInputTokens),
        eq(usageEvents.outputTokens, 0),
        eq(usageEvents.toolCallCount, 0),
        eq(usageEvents.sessionId, claim.sessionId),
        eq(usageEvents.chatId, claim.chatId),
        eq(usageEvents.workflowRunId, claim.workflowRunId),
      ),
    )
    .where(
      and(
        eq(attempts.id, claim.id),
        eq(attempts.userId, claim.userId),
        eq(attempts.sessionId, claim.sessionId),
        eq(attempts.chatId, claim.chatId),
        eq(attempts.workflowRunId, claim.workflowRunId),
        eq(attempts.messageId, claim.messageId),
        eq(attempts.modelId, claim.modelId),
        eq(attempts.provider, claim.provider),
        eq(attempts.priceMicros, receiptMicros),
        eq(attempts.status, "settled"),
        eq(attempts.gatewayReceiptId, receiptId),
        eq(attempts.artifactKey, pointer.key),
        eq(attempts.artifactSha256, pointer.sha256),
        eq(attempts.artifactBytes, pointer.bytes),
        isNotNull(attempts.artifactVerifiedAt),
        isNotNull(attempts.settledAt),
      ),
    )
    .limit(1);
  return row ? { balanceCents: row.balanceCents, duplicate: true } : null;
}

/**
 * Debit the known retail tariff, record one attributed usage row, and settle
 * the image claim in one PostgreSQL transaction. It is intentionally not a
 * model-deal token debit: the retail amount was fixed before the dispatch.
 * All tenant/model/chat fields come from the persisted owner-scoped claim.
 */
export async function settleImageDispatch(
  claim: ImageClaim,
  receiptId: string,
  receiptMicros: number,
  enforceCreditBlock: boolean,
): Promise<{ balanceCents: number; duplicate: boolean } | null> {
  if (
    !/^[a-zA-Z0-9_.:-]{16,128}$/.test(receiptId) ||
    !Number.isSafeInteger(receiptMicros) ||
    receiptMicros <= 0 ||
    receiptMicros !== claim.priceMicros
  )
    return null;
  return db.transaction(async (tx) => {
    const prepared = await prepareLots(tx, claim.userId);
    const [current] = await tx
      .select({
        admin: users.isAdmin,
        accrued: users.billingAccruedMicros,
        balance: users.creditBalanceCents,
      })
      .from(users)
      .where(eq(users.id, claim.userId));
    if (!current || (!enforceCreditBlock && !current.admin)) return null;
    const [attempt] = await tx
      .select()
      .from(attempts)
      .where(and(eq(attempts.id, claim.id), eq(attempts.userId, claim.userId)))
      .for("update");
    if (
      !attempt ||
      attempt.priceMicros !== claim.priceMicros ||
      attempt.chatId !== claim.chatId ||
      attempt.sessionId !== claim.sessionId ||
      attempt.workflowRunId !== claim.workflowRunId ||
      attempt.messageId !== claim.messageId ||
      attempt.modelId !== claim.modelId ||
      attempt.provider !== claim.provider
    )
      return null;
    if (attempt.status === "settled") {
      return attempt.gatewayReceiptId === receiptId
        ? { balanceCents: current.balance, duplicate: true }
        : null;
    }
    if (
      attempt.status !== "verified" ||
      attempt.gatewayReceiptId !== receiptId ||
      !attempt.artifactKey ||
      !attempt.artifactSha256 ||
      attempt.artifactBytes === null ||
      !attempt.artifactVerifiedAt ||
      !isImageArtifactPointer(
        { userId: claim.userId, operationId: claim.id },
        {
          key: attempt.artifactKey,
          sha256: attempt.artifactSha256,
          bytes: attempt.artifactBytes,
        },
      )
    )
      return null;
    // Never put a non-admin's account below zero on image settlement. A
    // concurrent language charge can still consume reserved funds: until
    // shared pre-dispatch reservations exist the runtime flag remains off.
    if (
      enforceCreditBlock &&
      prepared.balanceCents * 10_000 - current.accrued < receiptMicros
    )
      return null;
    const reference = `image:${attempt.id}`;
    const [inserted] = await tx
      .insert(billingUsageEvents)
      .values({
        id: nanoid(),
        userId: claim.userId,
        reference,
        costMicros: receiptMicros,
        modelId: attempt.modelId,
      })
      .onConflictDoNothing({
        target: [billingUsageEvents.userId, billingUsageEvents.reference],
      })
      .returning({ id: billingUsageEvents.id });
    // An unexpected orphan ledger entry is not settlement authority.
    if (!inserted) return null;
    const micros = current.accrued + receiptMicros;
    const chargedCents = Math.floor(micros / 10_000);
    if (chargedCents > 0) await spendFromLots(tx, claim.userId, chargedCents);
    const balanceCents = current.balance - chargedCents;
    await tx
      .update(users)
      .set({
        billingAccruedMicros: micros % 10_000,
        creditBalanceCents: balanceCents,
      })
      .where(eq(users.id, claim.userId));
    if (chargedCents > 0)
      await tx.insert(creditTransactions).values({
        id: nanoid(),
        userId: claim.userId,
        type: "usage_debit",
        amountCents: -chargedCents,
        balanceAfterCents: balanceCents,
        description: `Image generation: ${attempt.modelId}`,
        modelId: attempt.modelId,
        billingReference: reference,
      });
    await tx.insert(usageEvents).values({
      id: `image:${attempt.id}`,
      userId: claim.userId,
      source: "web",
      agentType: "image",
      provider: attempt.provider,
      modelId: attempt.modelId,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      costUsd: receiptMicros / 1_000_000,
      toolCallCount: 0,
      sessionId: attempt.sessionId,
      chatId: attempt.chatId,
      workflowRunId: attempt.workflowRunId,
    });
    await tx
      .update(attempts)
      .set({
        status: "settled",
        gatewayReceiptId: receiptId,
        settledAt: new Date(),
      })
      .where(eq(attempts.id, attempt.id));
    return { balanceCents, duplicate: false };
  });
}
