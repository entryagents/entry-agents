import "server-only";
import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { db } from "@/lib/db/client";
import {
  creditOperationHolds as holds,
  imageGenerationAttempts as legacy,
  users,
} from "@/lib/db/schema";
import {
  reserveStagedCreditTx,
  type CreditHoldScope,
} from "@/lib/billing/shared-credit-hold-authority";
import {
  imageOperationId,
  type ImageDispatchIdentity,
} from "./image-dispatch-store";
import { quoteImagePair, type GatewayImageModel } from "./image-catalog";

// Deliberately outside the live schema/migration registry. The SQL fixture
// is only loaded by a disposable local PostgreSQL test. No production caller.
const claims = pgTable("staged_image_credit_claims", {
  operationId: text("operation_id").primaryKey(),
  owner: text("owner").notNull(),
  sessionId: text("session_id").notNull(),
  chatId: text("chat_id").notNull(),
  workflowRunId: text("workflow_run_id").notNull(),
  messageId: text("message_id").notNull(),
  modelId: text("model_id").notNull(),
  provider: text("provider").notNull(),
  size: text("size").notNull(),
  quality: text("quality").notNull(),
  quoteVersion: text("quote_version").notNull(),
  retailMicros: integer("retail_micros").notNull(),
  policyRevision: integer("policy_revision").notNull(),
  promptDigest: text("prompt_digest").notNull(),
  tariffDigest: text("tariff_digest").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const id = (value: string) =>
  typeof value === "string" && /^[A-Za-z0-9_.:/-]{1,192}$/.test(value);

/** This candidate only registers/reserves; it cannot authorize dispatch,
 * settle, or write a legacy image attempt. Policy revision is a fixture
 * input, NOT trusted live entitlement. Never call this from runtime.
 */
export async function reserveStagedImageClaim(input: {
  identity: ImageDispatchIdentity;
  model: GatewayImageModel;
  size: string;
  quality: string;
  policyRevision: number;
  promptDigest: string;
}) {
  const { identity, model, size, quality, policyRevision, promptDigest } =
    input;
  const quote = quoteImagePair(model, size, quality);
  if (
    !id(identity.userId) ||
    !id(identity.sessionId) ||
    !id(identity.chatId) ||
    !id(identity.workflowRunId) ||
    !id(identity.messageId) ||
    typeof identity.toolCallId !== "string" ||
    !identity.toolCallId ||
    identity.toolCallId.length > 512 ||
    !id(model.id) ||
    !id(model.provider) ||
    !quote?.quoteVersion ||
    !/^[a-f0-9]{64}$/.test(quote.quoteVersion) ||
    quote.size !== size ||
    quote.quality !== quality ||
    !Number.isSafeInteger(quote.costMicros) ||
    quote.costMicros <= 0 ||
    quote.costMicros > 100_000_000 ||
    !Number.isSafeInteger(policyRevision) ||
    policyRevision < 0 ||
    policyRevision > 2147483647 ||
    !/^[a-f0-9]{64}$/.test(promptDigest)
  )
    return { outcome: "invalid" as const };
  const operationId = imageOperationId(identity);
  const tariffDigest = hash([
    "entry-image-retail-v1",
    model.id,
    model.provider,
    size,
    quality,
    quote.quoteVersion,
    quote.costMicros,
    policyRevision,
  ]);
  const scope: CreditHoldScope = {
    owner: identity.userId,
    attempt: operationId,
    producer: "image",
    model: model.id,
    tariff: tariffDigest,
  };
  const candidate = {
    operationId,
    owner: identity.userId,
    sessionId: identity.sessionId,
    chatId: identity.chatId,
    workflowRunId: identity.workflowRunId,
    messageId: identity.messageId,
    modelId: model.id,
    provider: model.provider,
    size,
    quality,
    quoteVersion: quote.quoteVersion,
    retailMicros: quote.costMicros,
    policyRevision,
    promptDigest,
    tariffDigest,
  };
  const exactHold = async (tx: Tx) => {
    const [row] = await tx
      .select()
      .from(holds)
      .where(
        and(eq(holds.owner, scope.owner), eq(holds.attempt, scope.attempt)),
      )
      .for("update");
    return row &&
      row.producer === scope.producer &&
      row.model === scope.model &&
      row.tariff === scope.tariff &&
      row.maximumMicros === candidate.retailMicros
      ? row
      : null;
  };
  return db.transaction(async (tx) => {
    // Same owner row as credit authority, before reading claims or hold lots.
    const [owner] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, scope.owner))
      .for("update");
    if (!owner) return { outcome: "invalid" as const };
    const [existing] = await tx
      .select()
      .from(claims)
      .where(eq(claims.operationId, operationId))
      .for("update");
    if (existing) {
      if (
        Object.entries(candidate).some(
          ([key, value]) => existing[key as keyof typeof candidate] !== value,
        )
      )
        return { outcome: "conflict" as const };
      const row = await exactHold(tx);
      return row
        ? {
            outcome: "duplicate" as const,
            operationId,
            holdId: row.id,
            state: row.state,
          }
        : { outcome: "conflict" as const };
    }
    // Existing legacy operation/uncertain liability is not made safe by
    // replaying under a new store. No staged claim beside unknown legacy.
    const [sameLegacy] = await tx
      .select({ id: legacy.id })
      .from(legacy)
      .where(eq(legacy.id, operationId))
      .limit(1);
    const [oldPending] = await tx
      .select({ id: legacy.id })
      .from(legacy)
      .where(
        and(
          eq(legacy.userId, scope.owner),
          inArray(legacy.status, ["claimed", "unknown", "verified"]),
        ),
      )
      .limit(1);
    const [legacyMessage] = await tx
      .select({ id: legacy.id })
      .from(legacy)
      .where(
        and(
          eq(legacy.userId, scope.owner),
          eq(legacy.chatId, identity.chatId),
          eq(legacy.messageId, identity.messageId),
        ),
      )
      .limit(1);
    // A settled legacy operation may have lost UI delivery. Without exact
    // delivery recovery, even a changed tool ID in that message is held.
    if (sameLegacy || oldPending || legacyMessage)
      return { outcome: "legacy_unresolved" as const };
    // This first increment has no terminal recovery. A changed tool ID in
    // the same logical assistant message cannot open a fresh reservation.
    const [sameMessage] = await tx
      .select({ id: claims.operationId })
      .from(claims)
      .where(
        and(
          eq(claims.owner, scope.owner),
          eq(claims.chatId, identity.chatId),
          eq(claims.messageId, identity.messageId),
        ),
      )
      .limit(1);
    if (sameMessage) return { outcome: "message_held" as const };
    const reservation = await reserveStagedCreditTx(
      tx,
      scope,
      candidate.retailMicros,
    );
    if (reservation.outcome !== "reserved") {
      // A preexisting orphan hold is not evidence of a successful image claim.
      return reservation.outcome === "duplicate"
        ? { outcome: "conflict" as const }
        : reservation;
    }
    const row = await exactHold(tx);
    if (!row || row.state !== "held")
      throw new Error("Image hold invariant failed");
    // FK (owner, operation_id) points to its exact immutable hold attempt.
    // A failed insert throws and rolls back hold AND allocation.
    await tx.insert(claims).values(candidate);
    return { outcome: "reserved" as const, operationId, holdId: row.id };
  });
}
