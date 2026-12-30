import "server-only";
import { createHash } from "node:crypto";
import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  notExists,
  sql,
} from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import {
  imageGenerationAttempts as attempts,
  billingUsageEvents,
  creditOperationHolds,
  creditTransactions,
  usageEvents,
  users,
} from "@/lib/db/schema";
import { prepareLots, spendFromLots } from "@/lib/billing/credit-lots";
import {
  reserveStagedCreditTx,
  settleStagedCreditTx,
  sharedCreditHoldAuthorityReady,
  transitionStagedCreditTx,
  type CreditHoldScope,
} from "@/lib/billing/shared-credit-hold-authority";
import type { GatewayImageRefusal } from "./gateway-image-transport";
import { imageDimensions, isImageQuality } from "./image-catalog";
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
  sharedCreditScope?: CreditHoldScope;
  refusalQuote?: {
    size: string;
    quality: string;
    version: string;
    gatewayAuthority: string;
  };
};

/** Immutable provider request binding for the coordinated credit path.
 * Only a digest is persisted, in the hold tariff; never persist the prompt. */
type ImageRequestBinding = {
  prompt: string;
  size: string;
  quality?: string;
  quoteVersion?: string;
  gatewayAuthority?: string;
};
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

function sharedImageScope(
  claim: ImageClaim,
  binding: ImageRequestBinding | undefined,
): CreditHoldScope | null {
  if (
    !binding ||
    typeof binding.prompt !== "string" ||
    !binding.prompt.length ||
    binding.prompt.length > 2000 ||
    !imageDimensions(binding.size) ||
    !isImageQuality(binding.quality) ||
    !binding.quoteVersion ||
    !/^[a-f0-9]{64}$/.test(binding.quoteVersion) ||
    (binding.gatewayAuthority !== undefined &&
      !/^[a-f0-9]{64}$/.test(binding.gatewayAuthority))
  )
    return null;
  return {
    owner: claim.userId,
    attempt: claim.id,
    producer: "image",
    model: claim.modelId,
    tariff: hash([
      "entry-image-shared-v1",
      claim.id,
      claim.modelId,
      claim.provider,
      binding.size,
      binding.quality,
      binding.quoteVersion,
      claim.priceMicros,
      hash([claim.id, binding.prompt]),
      ...(binding.gatewayAuthority ? [binding.gatewayAuthority] : []),
    ]),
  };
}

function matchesSharedImageScope(claim: ImageClaim): boolean {
  const scope = claim.sharedCreditScope;
  return Boolean(
    scope &&
    scope.owner === claim.userId &&
    scope.attempt === claim.id &&
    scope.producer === "image" &&
    scope.model === claim.modelId,
  );
}

// Reserve and dispatch authorization must roll back together with the real
// image attempt if any invariant fails inside their shared transaction.
class ImageClaimPublicationError extends Error {
  constructor() {
    super("Image attempt and shared authorization were not published");
    this.name = "ImageClaimPublicationError";
  }
}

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
  binding?: ImageRequestBinding,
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
  // Hard-off in current releases. This is the existing runtime producer,
  // not a separate image-attempt store. Never fall back if coordination is
  // required but the exact request binding cannot be proven.
  const coordinated = sharedCreditHoldAuthorityReady();
  const creditScope = coordinated ? sharedImageScope(claim, binding) : null;
  if (coordinated && !creditScope) return null;
  if (creditScope) {
    claim.sharedCreditScope = creditScope;
    if (
      binding?.gatewayAuthority &&
      /^[a-f0-9]{64}$/.test(binding.gatewayAuthority)
    )
      claim.refusalQuote = {
        size: binding!.size,
        quality: binding!.quality!,
        version: binding!.quoteVersion!,
        gatewayAuthority: binding.gatewayAuthority,
      };
  }
  const { sharedCreditScope: _hold, ...attemptValues } = claim;
  try {
    return await db.transaction(async (tx) => {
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
      if (creditScope) {
        // Old unresolved effects cannot be covered by a new authority. Drain
        // them before any coordinated dispatch. Other shared image holds are
        // already included by reserveStagedCreditTx, never subtract twice.
        const [legacyPending] = await tx
          .select({ id: attempts.id })
          .from(attempts)
          .leftJoin(
            creditOperationHolds,
            and(
              eq(creditOperationHolds.owner, attempts.userId),
              eq(creditOperationHolds.attempt, attempts.id),
              eq(creditOperationHolds.producer, "image"),
              eq(creditOperationHolds.model, attempts.modelId),
              eq(creditOperationHolds.maximumMicros, attempts.priceMicros),
              inArray(creditOperationHolds.state, [
                "held",
                "dispatched",
                "unknown",
                "blocked",
              ]),
            ),
          )
          .where(
            and(
              eq(attempts.userId, identity.userId),
              inArray(attempts.status, ["claimed", "unknown", "verified"]),
              isNull(creditOperationHolds.id),
            ),
          )
          .limit(1);
        if (legacyPending) return null;
        const reserved = await reserveStagedCreditTx(
          tx,
          creditScope,
          claim.priceMicros,
        );
        if (reserved.outcome !== "reserved") return null;
      } else {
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
          prepared.balanceCents * 10_000 -
            current.accrued -
            (pending?.sum ?? 0) <
            claim.priceMicros
        )
          return null;
      }
      const [inserted] = await tx
        .insert(attempts)
        .values({ ...attemptValues, status: "claimed" })
        .onConflictDoNothing()
        .returning({ id: attempts.id });
      if (creditScope) {
        if (!inserted) throw new ImageClaimPublicationError();
        const authorized = await transitionStagedCreditTx(
          tx,
          creditScope,
          "dispatch",
        );
        if (authorized.outcome !== "dispatch_once")
          throw new ImageClaimPublicationError();
      }
      return inserted ? claim : null;
    });
  } catch (error) {
    if (error instanceof ImageClaimPublicationError) return null;
    throw error;
  }
}

// A replay reconstructs the immutable shared hold scope from the exact
// original request. It may only read a status; it never returns dispatch permission.
export async function findImageRefusalClaim(
  identity: ImageDispatchIdentity,
  model: { id: string; provider: string; costMicros: number },
  binding: ImageRequestBinding,
): Promise<ImageClaim | null> {
  if (!sharedCreditHoldAuthorityReady()) return null;
  const { toolCallId: _, ...ownerScope } = identity;
  const claim: ImageClaim = {
    ...ownerScope,
    id: imageOperationId(identity),
    modelId: model.id,
    provider: model.provider,
    priceMicros: model.costMicros,
  };
  const scope = sharedImageScope(claim, binding);
  if (
    !scope ||
    !binding.gatewayAuthority ||
    !/^[a-f0-9]{64}$/.test(binding.gatewayAuthority)
  )
    return null;
  claim.sharedCreditScope = scope;
  claim.refusalQuote = {
    size: binding.size,
    quality: binding.quality!,
    version: binding.quoteVersion!,
    gatewayAuthority: binding.gatewayAuthority,
  };
  const [prior] = await db
    .select({ id: attempts.id })
    .from(attempts)
    .innerJoin(
      creditOperationHolds,
      and(
        eq(creditOperationHolds.owner, scope.owner),
        eq(creditOperationHolds.attempt, scope.attempt),
        eq(creditOperationHolds.producer, "image"),
        eq(creditOperationHolds.model, scope.model),
        eq(creditOperationHolds.tariff, scope.tariff),
        eq(creditOperationHolds.maximumMicros, claim.priceMicros),
        inArray(creditOperationHolds.state, [
          "dispatched",
          "unknown",
          "settled",
        ]),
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
        eq(attempts.priceMicros, claim.priceMicros),
        sql`${attempts.refusalQuote} = ${JSON.stringify(claim.refusalQuote)}::jsonb`,
        inArray(attempts.status, ["claimed", "unknown", "refused"]),
      ),
    )
    .limit(1);
  return prior ? claim : null;
}

/** An authenticated, exact affirmative refusal releases only its own shared
 * hold. No artifact or usage event is fabricated. Canonical zero journal and
 * terminal attempt publication are atomic, with no second provider dispatch. */
export async function settleImagePreflightRefusal(
  claim: ImageClaim,
  receipt: GatewayImageRefusal,
): Promise<boolean> {
  if (
    !sharedCreditHoldAuthorityReady() ||
    !matchesSharedImageScope(claim) ||
    !claim.refusalQuote ||
    receipt.operationId !== claim.id ||
    receipt.modelId !== claim.modelId ||
    receipt.quotedCostMicros !== claim.priceMicros ||
    receipt.size !== claim.refusalQuote.size ||
    receipt.quality !== claim.refusalQuote.quality ||
    receipt.version !== claim.refusalQuote.version ||
    receipt.gatewayAuthority !== claim.refusalQuote.gatewayAuthority ||
    !/^gwi_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      receipt.receiptId,
    )
  )
    return false;
  const scope = claim.sharedCreditScope!;
  const proof = {
    key: hash(["entry-image-provider-receipt-v1", receipt.receiptId]),
    digest: hash([
      "entry-image-refused-v1",
      claim.id,
      scope.tariff,
      receipt.modelId,
      receipt.size,
      receipt.quality,
      receipt.version,
      receipt.gatewayAuthority,
      receipt.quotedCostMicros,
      receipt.receiptId,
    ]),
    billedMicros: 0,
  };
  return db.transaction(async (tx) => {
    await prepareLots(tx, claim.userId);
    const [row] = await tx
      .select()
      .from(attempts)
      .where(and(eq(attempts.id, claim.id), eq(attempts.userId, claim.userId)))
      .for("update");
    if (
      !row ||
      row.sessionId !== claim.sessionId ||
      row.chatId !== claim.chatId ||
      row.workflowRunId !== claim.workflowRunId ||
      row.messageId !== claim.messageId ||
      row.modelId !== claim.modelId ||
      row.provider !== claim.provider ||
      row.priceMicros !== claim.priceMicros ||
      row.refusalQuote?.size !== receipt.size ||
      row.refusalQuote.quality !== receipt.quality ||
      row.refusalQuote.version !== receipt.version ||
      row.refusalQuote.gatewayAuthority !== receipt.gatewayAuthority
    )
      return false;
    // Match the original maximum and full immutable hold scope. Refused
    // replay never repairs an orphan via settlement (normal lot prep may run).
    const [hold] = await tx
      .select()
      .from(creditOperationHolds)
      .where(
        and(
          eq(creditOperationHolds.owner, scope.owner),
          eq(creditOperationHolds.attempt, scope.attempt),
          eq(creditOperationHolds.producer, scope.producer),
          eq(creditOperationHolds.model, scope.model),
          eq(creditOperationHolds.tariff, scope.tariff),
          eq(creditOperationHolds.maximumMicros, claim.priceMicros),
        ),
      )
      .limit(1);
    if (!hold) return false;
    if (row.status === "refused") {
      if (
        row.gatewayReceiptId !== receipt.receiptId ||
        hold.state !== "settled" ||
        hold.receiptKey !== proof.key ||
        hold.receiptDigest !== proof.digest ||
        hold.billedMicros !== 0 ||
        hold.chargedCents !== 0
      )
        return false;
      const [journal] = await tx
        .select({ id: billingUsageEvents.id })
        .from(billingUsageEvents)
        .where(
          and(
            eq(billingUsageEvents.userId, scope.owner),
            eq(billingUsageEvents.reference, "image:" + claim.id),
            eq(billingUsageEvents.modelId, claim.modelId),
            eq(billingUsageEvents.costMicros, 0),
          ),
        )
        .limit(1);
      return Boolean(journal);
    }
    if (row.status !== "claimed" && row.status !== "unknown") return false;
    const settled = await settleStagedCreditTx(tx, scope, proof);
    if (settled.outcome !== "settled") return false;
    const [updated] = await tx
      .update(attempts)
      .set({
        status: "refused",
        gatewayReceiptId: receipt.receiptId,
        settledAt: new Date(),
      })
      .where(and(eq(attempts.id, claim.id), eq(attempts.userId, claim.userId)))
      .returning({ id: attempts.id });
    if (!updated) throw new ImageClaimPublicationError();
    return true;
  });
}

export async function markImageDispatchUnknown(
  claim: ImageClaim,
): Promise<void> {
  const where = and(
    eq(attempts.id, claim.id),
    eq(attempts.userId, claim.userId),
    eq(attempts.status, "claimed"),
  );
  if (!claim.sharedCreditScope) {
    if (sharedCreditHoldAuthorityReady()) return;
    await db.update(attempts).set({ status: "unknown" }).where(where);
    return;
  }
  if (!matchesSharedImageScope(claim)) return;
  await db.transaction(async (tx) => {
    await prepareLots(tx, claim.userId);
    const [row] = await tx
      .select({ id: attempts.id })
      .from(attempts)
      .where(where)
      .for("update");
    // A verified attempt retains its financial receipt; do not turn a
    // known payment into unknown merely because delivery failed.
    if (!row) return;
    const transitioned = await transitionStagedCreditTx(
      tx,
      claim.sharedCreditScope!,
      "unknown",
    );
    if (transitioned.outcome !== "unknown") return;
    await tx.update(attempts).set({ status: "unknown" }).where(where);
  });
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
 * published the attempt and ledger records, including its shared hold when
 * coordinated. This is not a claim or authorization to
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
  const scope = claim.sharedCreditScope;
  if (
    (scope && !matchesSharedImageScope(claim)) ||
    (!scope && sharedCreditHoldAuthorityReady())
  )
    return null;
  // The read-only fallback must verify the same immutable settlement as the
  // normal coordinated replay, in the same SQL statement as the app records.
  // Missing scope cannot reinterpret an already coordinated claim as legacy.
  const holdQuery = db
    .select({ id: creditOperationHolds.id })
    .from(creditOperationHolds)
    .where(
      scope
        ? settledSharedImageHoldPredicate(claim, scope, receiptId, pointer)
        : and(
            eq(creditOperationHolds.owner, claim.userId),
            eq(creditOperationHolds.attempt, claim.id),
          ),
    );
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
        scope ? exists(holdQuery) : notExists(holdQuery),
      ),
    )
    .limit(1);
  return row ? { balanceCents: row.balanceCents, duplicate: true } : null;
}

function sharedImageReceipt(
  claim: ImageClaim,
  receiptId: string,
  pointer: ImageArtifactPointer,
) {
  return {
    key: hash(["entry-image-provider-receipt-v1", receiptId]),
    digest: hash([
      "entry-image-shared-receipt-v1",
      claim.id,
      claim.sharedCreditScope?.tariff,
      claim.modelId,
      claim.provider,
      claim.priceMicros,
      receiptId,
      pointer.key,
      pointer.sha256,
      pointer.bytes,
    ]),
    billedMicros: claim.priceMicros,
  };
}

function settledSharedImageHoldPredicate(
  claim: ImageClaim,
  scope: CreditHoldScope,
  receiptId: string,
  pointer: ImageArtifactPointer,
) {
  const receipt = sharedImageReceipt(claim, receiptId, pointer);
  return and(
    eq(creditOperationHolds.owner, scope.owner),
    eq(creditOperationHolds.attempt, scope.attempt),
    eq(creditOperationHolds.producer, scope.producer),
    eq(creditOperationHolds.model, scope.model),
    eq(creditOperationHolds.tariff, scope.tariff),
    eq(creditOperationHolds.maximumMicros, claim.priceMicros),
    eq(creditOperationHolds.state, "settled"),
    eq(creditOperationHolds.receiptKey, receipt.key),
    eq(creditOperationHolds.receiptDigest, receipt.digest),
    eq(creditOperationHolds.billedMicros, receipt.billedMicros),
  );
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
  if (
    (claim.sharedCreditScope && !matchesSharedImageScope(claim)) ||
    (!claim.sharedCreditScope && sharedCreditHoldAuthorityReady())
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
    if (
      (attempt.status !== "verified" && attempt.status !== "settled") ||
      attempt.gatewayReceiptId !== receiptId ||
      !attempt.artifactKey ||
      !attempt.artifactSha256 ||
      attempt.artifactBytes === null ||
      !attempt.artifactVerifiedAt
    )
      return null;
    const pointer = {
      key: attempt.artifactKey,
      sha256: attempt.artifactSha256,
      bytes: attempt.artifactBytes,
    };
    if (
      !isImageArtifactPointer(
        { userId: claim.userId, operationId: claim.id },
        pointer,
      )
    )
      return null;
    if (!claim.sharedCreditScope) {
      // A rollback of the readiness gate does not grant legacy settlement
      // authority for an already reserved operation. Owner lock is held.
      const [existingHold] = await tx
        .select({ id: creditOperationHolds.id })
        .from(creditOperationHolds)
        .where(
          and(
            eq(creditOperationHolds.owner, claim.userId),
            eq(creditOperationHolds.attempt, claim.id),
          ),
        )
        .limit(1);
      if (existingHold) return null;
    }
    if (attempt.status === "settled") {
      if (claim.sharedCreditScope) {
        // This is a read-only replay. Calling settlement on an inconsistent
        // already-settled attempt could debit an orphan hold a second time.
        const scope = claim.sharedCreditScope;
        const [existing] = await tx
          .select({ id: creditOperationHolds.id })
          .from(creditOperationHolds)
          .where(
            settledSharedImageHoldPredicate(claim, scope, receiptId, pointer),
          )
          .limit(1);
        if (!existing) return null;
      }
      return { balanceCents: current.balance, duplicate: true };
    }
    const reference = `image:${attempt.id}`;
    let balanceCents: number;
    if (claim.sharedCreditScope) {
      const settled = await settleStagedCreditTx(
        tx,
        claim.sharedCreditScope,
        sharedImageReceipt(claim, receiptId, pointer),
      );
      // The receipt is retained on a blocked hold, but never publish an
      // unpaid image. A duplicate hold beside a non-settled attempt is
      // inconsistent: atomic publication must create both together.
      if (settled.outcome !== "settled") return null;
      balanceCents = settled.balanceAfter;
    } else {
      // Never put a non-admin's account below zero on image settlement. A
      // concurrent language charge can still consume reserved funds: until
      // shared pre-dispatch reservations exist the runtime flag remains off.
      if (
        enforceCreditBlock &&
        prepared.balanceCents * 10_000 - current.accrued < receiptMicros
      )
        return null;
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
      balanceCents = current.balance - chargedCents;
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
    }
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
