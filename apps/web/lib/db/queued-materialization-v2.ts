/** Unwired V2 materialization evidence. No dispatch or release authority. */
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  type ContinuityJournalTx,
  QUEUE_ACCEPTED_KIND,
  QUEUE_MATERIALIZED_KIND,
  allocateContinuitySequence,
  isBoundedContinuityId,
} from "./continuity-journal";
import {
  chatContinuityEvents as events,
  chatIngressAttemptHeads as heads,
  chatIngressAttempts as attempts,
  chatMessages,
  chatQueueMaterializationBindings as bindings,
  chats,
  sessions,
  users,
} from "./schema";
import type { DrizzleClient } from "./client-impl";
import {
  existingQueuedUserBodyMatches,
  prepareQueuedUserBody,
} from "@/lib/chat/queued-user-body";

type Prepared = ReturnType<typeof prepareQueuedUserBody>;
type Scope = Readonly<{
  chatId: string;
  sessionId: string;
  userId: string;
  ownershipEpoch: string;
}>;
export type StagedQueueMaterializationV2 = Readonly<{
  ownershipEpoch: string;
  expectedRevision: number;
  expectedMessageId: string;
}>;
export type QueueMaterializationReceiptV2 = Readonly<{
  version: 2;
  generation: string;
  userMessageId: string;
  digest: string;
}>;

function digest(
  scope: Scope,
  prepared: Prepared,
  generation: string,
  queueAfterCount: number,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "entry-queued-materialization-v2",
        scope.userId,
        scope.sessionId,
        scope.chatId,
        scope.ownershipEpoch,
        prepared.body.id,
        prepared.receipt.digest,
        generation,
        queueAfterCount,
      ]),
    )
    .digest("hex");
}

function boundedScope(scope: Scope, messageId: string): boolean {
  return (
    [scope.chatId, scope.sessionId, scope.userId, messageId].every(
      isBoundedContinuityId,
    ) &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      scope.ownershipEpoch,
    ) &&
    scope.ownershipEpoch.length === 36
  );
}

async function enrollment(tx: ContinuityJournalTx, scope: Scope) {
  const [head] = await tx
    .select()
    .from(heads)
    .where(eq(heads.chatId, scope.chatId));
  return head?.sessionId === scope.sessionId &&
    head.tenantId === scope.userId &&
    head.ownershipEpoch === scope.ownershipEpoch
    ? head
    : null;
}

/** Run under owner/session/chat locks, before the first message INSERT.
 * Marker or journal ambiguity is a refusal, never legacy fallback. */
export async function reserveQueueMaterializationV2(
  tx: ContinuityJournalTx,
  scope: Scope,
  staged: StagedQueueMaterializationV2,
  prepared: Prepared,
  queueAfterCount: number,
): Promise<() => Promise<QueueMaterializationReceiptV2>> {
  const id = prepared.body.id;
  const reject = () => new Error("Queue materialization V2 is not eligible");
  if (
    !boundedScope(scope, id) ||
    staged.expectedMessageId !== id ||
    staged.ownershipEpoch !== scope.ownershipEpoch ||
    !Number.isSafeInteger(staged.expectedRevision) ||
    staged.expectedRevision < 0 ||
    !Number.isSafeInteger(queueAfterCount) ||
    queueAfterCount < 0 ||
    queueAfterCount > 19
  )
    throw reject();
  const head = await enrollment(tx, scope);
  if (!head || head.revision !== BigInt(staged.expectedRevision))
    throw reject();
  // Any open direct attempt, or any prior direct attempt for this logical
  // message, conflicts with first queue materialization. No second ledger.
  const [conflict] = await tx
    .select({ id: attempts.attemptId })
    .from(attempts)
    .where(
      and(
        eq(attempts.chatId, scope.chatId),
        sql`(${attempts.status} not in ('cancelled','completed','failed') or ${attempts.userMessageId} = ${id})`,
      ),
    )
    .limit(1);
  if (conflict) throw reject();
  const [prior] = await tx
    .select({ id: events.commandId })
    .from(events)
    .where(
      and(
        eq(events.chatId, scope.chatId),
        eq(events.kind, QUEUE_MATERIALIZED_KIND),
        eq(events.commandId, id),
      ),
    )
    .limit(1);
  // Same unique journal identity across V1 and V2. No upgrade or reuse.
  if (prior) throw reject();
  const [accepted] = await tx
    .select({ tenantId: events.tenantId, version: events.version })
    .from(events)
    .where(
      and(
        eq(events.chatId, scope.chatId),
        eq(events.kind, QUEUE_ACCEPTED_KIND),
        eq(events.commandId, id),
      ),
    )
    .limit(1);
  if (!accepted || accepted.tenantId !== scope.userId || accepted.version !== 1)
    throw reject();

  // Capture the exact owning transaction and canonical preparation; the
  // append function is private so a separate caller cannot skip preflight.
  // This callback never crosses a Workflow step/serialization boundary.
  return () =>
    appendQueueMaterializationV2(tx, scope, prepared, queueAfterCount);
}

/** Call only after acknowledged first message insertion and exact queue-head
 * removal in the SAME owning transaction. The ordinary journal sequence
 * allocates a committed generation. A binding survives only that row's
 * lifetime; the event itself survives transcript deletion. */
async function appendQueueMaterializationV2(
  tx: ContinuityJournalTx,
  scope: Scope,
  prepared: Prepared,
  queueAfterCount: number,
): Promise<QueueMaterializationReceiptV2> {
  const sequence = await allocateContinuitySequence(tx, scope.chatId);
  const generation = sequence.toString();
  const payloadHash = digest(scope, prepared, generation, queueAfterCount);
  const [event] = await tx
    .insert(events)
    .values({
      chatId: scope.chatId,
      tenantId: scope.userId,
      sequence,
      version: 2,
      kind: QUEUE_MATERIALIZED_KIND,
      commandId: prepared.body.id,
      payloadHash,
      queueAfterCount,
    })
    .returning({ sequence: events.sequence });
  if (event?.sequence !== sequence)
    throw new Error("Queue materialization V2 event was not applied");
  const [binding] = await tx
    .insert(bindings)
    .values({ messageId: prepared.body.id, chatId: scope.chatId, sequence })
    .returning({ messageId: bindings.messageId });
  if (binding?.messageId !== prepared.body.id)
    throw new Error(
      "Queue materialization V2 lifetime binding was not applied",
    );
  return {
    version: 2,
    generation,
    userMessageId: prepared.body.id,
    digest: payloadHash,
  };
}

/** Lookup-only acknowledgement after lost commit response. Caller supplies
 * a server-owned canonical body/settings witness, never a client digest.
 * This is evidence of materialization, not permission to dispatch. */
export async function readQueueMaterializationV2(
  db: Pick<DrizzleClient, "transaction">,
  inputScope: Scope,
  inputMessage: Parameters<typeof prepareQueuedUserBody>[1],
  modelId: string | null,
  reasoningEffort: string | null,
): Promise<QueueMaterializationReceiptV2 | null> {
  const scope = { ...inputScope };
  const verify = createQueueMaterializationV2Verifier(
    scope,
    inputMessage,
    modelId,
    reasoningEffort,
  );
  if (!verify) return null;
  return db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, scope.userId))
      .for("share");
    if (!owner) return null;
    const [session] = await tx
      .select({
        status: sessions.status,
        kind: sessions.kind,
        readOnlyGithub: sessions.readOnlyGithub,
      })
      .from(sessions)
      .where(
        and(
          eq(sessions.id, scope.sessionId),
          eq(sessions.userId, scope.userId),
        ),
      )
      .for("share");
    if (
      !session ||
      session.status === "archived" ||
      session.kind !== "interactive" ||
      session.readOnlyGithub
    )
      return null;
    const [chat] = await tx
      .select({ id: chats.id })
      .from(chats)
      .where(
        and(eq(chats.id, scope.chatId), eq(chats.sessionId, scope.sessionId)),
      )
      .for("update");
    if (!chat || !(await enrollment(tx, scope))) return null;
    return verify(tx, scope);
  });
}

/** Synchronous canonical preparation, detached from every caller-owned object.
 * The returned read-only verifier must be used under the exact owner SHARE,
 * session SHARE, chat UPDATE and enrollment/eligibility guards. It cannot
 * return a receipt for a different locked scope or accept a copied digest. */
export function createQueueMaterializationV2Verifier(
  inputScope: Scope,
  inputMessage: Parameters<typeof prepareQueuedUserBody>[1],
  modelId: string | null,
  reasoningEffort: string | null,
) {
  const scope = { ...inputScope };
  if (!boundedScope(scope, inputMessage?.id)) return null;
  let prepared: Prepared;
  try {
    prepared = prepareQueuedUserBody(
      scope,
      structuredClone(inputMessage),
      modelId,
      reasoningEffort,
    );
  } catch {
    return null;
  }
  return async (tx: ContinuityJournalTx, lockedScope: Scope) => {
    if (
      lockedScope.chatId !== scope.chatId ||
      lockedScope.sessionId !== scope.sessionId ||
      lockedScope.userId !== scope.userId ||
      lockedScope.ownershipEpoch !== scope.ownershipEpoch
    )
      return null;
    return verifyLockedQueueMaterializationV2(tx, scope, prepared);
  };
}

async function verifyLockedQueueMaterializationV2(
  tx: ContinuityJournalTx,
  scope: Scope,
  prepared: Prepared,
): Promise<QueueMaterializationReceiptV2 | null> {
  // Lock the exact current row BEFORE looking up its lifetime binding.
  // Legacy transcript deletion may acquire the message before the chat;
  // NOWAIT prevents inversions and uncertainty remains unverified.
  const [row] = await tx
    .select({
      id: chatMessages.id,
      role: chatMessages.role,
      parts: chatMessages.parts,
      metadata: chatMessages.metadata,
    })
    .from(chatMessages)
    .where(
      and(
        eq(chatMessages.id, prepared.body.id),
        eq(chatMessages.chatId, scope.chatId),
        eq(chatMessages.role, "user"),
      ),
    )
    .for("share", { noWait: true });
  if (
    !row ||
    !row.metadata ||
    typeof row.metadata !== "object" ||
    (row.metadata as Record<string, unknown>)[prepared.receipt.key] !==
      prepared.receipt.digest ||
    !existingQueuedUserBodyMatches(row, prepared)
  )
    return null;
  const [fact] = await tx
    .select({
      sequence: events.sequence,
      payloadHash: events.payloadHash,
      queueAfterCount: events.queueAfterCount,
    })
    .from(bindings)
    .innerJoin(
      events,
      and(
        eq(events.chatId, bindings.chatId),
        eq(events.sequence, bindings.sequence),
      ),
    )
    .where(
      and(
        eq(bindings.messageId, prepared.body.id),
        eq(bindings.chatId, scope.chatId),
        eq(events.tenantId, scope.userId),
        eq(events.kind, QUEUE_MATERIALIZED_KIND),
        eq(events.version, 2),
        eq(events.commandId, prepared.body.id),
      ),
    )
    .limit(1);
  if (!fact || fact.queueAfterCount === null) return null;
  const generation = fact.sequence.toString();
  const expectedHash = digest(
    scope,
    prepared,
    generation,
    fact.queueAfterCount,
  );
  if (fact.payloadHash !== expectedHash) return null;
  return {
    version: 2,
    generation,
    userMessageId: prepared.body.id,
    digest: expectedHash,
  };
}
