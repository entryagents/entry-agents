/**
 * Unwired PostgreSQL foundation for the offline ingress contract. There is
 * deliberately no global db import, environment switch, HTTP or workflow
 * caller. Never connect the fixture outcomes to an effect dispatcher.
 */
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import {
  type Attempt,
  type Command,
  type Outcome,
  type Scope,
  type Snapshot,
  evaluateIngress,
} from "@/lib/chat/continuity-eval/ingress-attempt-contract";
import type { DrizzleClient } from "./client-impl";
import { createQueueMaterializationV2Verifier } from "./queued-materialization-v2";
import {
  isReleaseBoundIngressReservation,
  matchesIngressReleaseWitness,
  type IngressReleaseWitness,
} from "@/lib/chat/continuity-eval/ingress-release-binding";
import {
  type ContinuityJournalTx,
  isBoundedContinuityId,
} from "./continuity-journal";
import {
  chatContinuityEvents,
  chatIngressAttemptHeads,
  chatIngressAttempts,
  chatMessages,
  chats,
  sessions,
  users,
} from "./schema";

type Db = Pick<DrizzleClient, "transaction">;
type OwnerScope = Omit<Scope, "ownershipEpoch">;
type Row = typeof chatIngressAttempts.$inferSelect;
type Head = typeof chatIngressAttemptHeads.$inferSelect;
type EligibilityProof = Readonly<{
  // Trusted server-side observation only, deliberately not a full billing
  // policy. A changed locked plan/admin state invalidates the proof.
  allowed: boolean;
  plan: typeof users.$inferSelect.plan;
  isAdmin: boolean;
}>;

type Prepare = Omit<
  Extract<Command, { type: "prepare" }>,
  "row" | "provenance"
>;
type Reserve = Omit<Extract<Command, { type: "reserve_dispatch" }>, "protocol">;
// Hook recovery is intentionally excluded; no live capability attestation.
type FoundationCommand =
  | Exclude<
      Command,
      { type: "prepare" | "reserve_dispatch" | "recover_hook_dispatch" }
    >
  | Prepare
  | Reserve;

type Result = Readonly<{
  outcome: Outcome;
  revision?: number;
  attemptId?: string;
}>;
type Enrollment =
  | Readonly<{ kind: "ready"; scope: Scope; revision: number }>
  | Readonly<{ kind: "not_found" | "blocked" }>;

const liveStatuses = new Set(["queued", "running", "sleeping", "resuming"]);

function numberRevision(head: Head): number {
  const revision = Number(head.revision);
  if (!Number.isSafeInteger(revision) || revision < 0)
    throw new Error("Ingress foundation revision overflow");
  return revision;
}

function scopeOf(head: Head): Scope {
  return {
    chatId: head.chatId,
    sessionId: head.sessionId,
    tenantId: head.tenantId,
    ownershipEpoch: head.ownershipEpoch,
  };
}

function matchingOwner(head: Head, scope: OwnerScope): boolean {
  return (
    head.chatId === scope.chatId &&
    head.sessionId === scope.sessionId &&
    head.tenantId === scope.tenantId
  );
}

function rowAttempt(row: Row, scope: Scope): Attempt {
  return {
    id: row.attemptId,
    commandId: row.commandId,
    userMessageId: row.userMessageId,
    payloadHash: row.payloadHash,
    mode: row.mode,
    scope,
    status: row.status,
    reservationId: row.reservationId,
    protocol: row.reservationId === null ? null : { kind: "unverified" },
    dispatchCount: row.reservationId === null ? 0 : 1,
    hookRecoveryInvalidated: row.hookRecoveryInvalidated,
    runId: row.runId,
    gateId: row.gateId,
    prepared: row.prepared,
  };
}

/** Billing owner SHARE -> authorized session SHARE -> exact chat UPDATE.
 * The old managed queue writer takes the same order. This lock helper
 * performs no provider I/O, callback, secret or transcript-content read. */
async function lockScope(tx: ContinuityJournalTx, scope: OwnerScope) {
  const [owner] = await tx
    .select({ plan: users.plan, isAdmin: users.isAdmin })
    .from(users)
    .where(eq(users.id, scope.tenantId))
    .for("share");
  if (!owner) return undefined;
  const [session] = await tx
    .select({
      kind: sessions.kind,
      status: sessions.status,
      readOnlyGithub: sessions.readOnlyGithub,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, scope.sessionId),
        eq(sessions.userId, scope.tenantId),
      ),
    )
    .for("share");
  if (!session) return undefined;
  const [chat] = await tx
    .select({
      sessionId: chats.sessionId,
      status: chats.status,
      activeStreamId: chats.activeStreamId,
    })
    .from(chats)
    .where(eq(chats.id, scope.chatId))
    .for("update");
  if (!chat || chat.sessionId !== scope.sessionId) return undefined;
  return { owner, session, chat };
}

/** Explicit enrollment only for an already-owned interactive session. DB
 * generates the epoch, not the caller or a client-supplied request ID.
 * Ownership transfer/manual repair is not supported; mismatched existing
 * head remains quarantined and is never silently re-enrolled. */
export async function enrollIngressFoundation(
  db: Db,
  inputScope: OwnerScope,
): Promise<Enrollment> {
  const scope = { ...inputScope };
  return db.transaction(async (tx) => {
    const locked = await lockScope(tx, scope);
    if (!locked) return { kind: "not_found" };
    if (
      locked.session.kind !== "interactive" ||
      locked.session.status === "archived" ||
      locked.session.readOnlyGithub ||
      locked.chat.activeStreamId !== null ||
      liveStatuses.has(locked.chat.status)
    )
      return { kind: "blocked" };
    const [existing] = await tx
      .select()
      .from(chatIngressAttemptHeads)
      .where(eq(chatIngressAttemptHeads.chatId, scope.chatId));
    if (existing)
      return matchingOwner(existing, scope)
        ? {
            kind: "ready",
            scope: scopeOf(existing),
            revision: numberRevision(existing),
          }
        : { kind: "not_found" };
    const [head] = await tx
      .insert(chatIngressAttemptHeads)
      .values({
        chatId: scope.chatId,
        tenantId: scope.tenantId,
        sessionId: scope.sessionId,
      })
      .returning();
    if (!head) throw new Error("Ingress foundation enrollment was not applied");
    return {
      kind: "ready",
      scope: scopeOf(head),
      revision: numberRevision(head),
    };
  });
}

async function queuedIdPresent(
  tx: ContinuityJournalTx,
  scope: Scope,
  messageId: string,
): Promise<boolean> {
  // The chat is already locked. Ask PostgreSQL for a boolean only; do not
  // transfer queued text, attachments, or arbitrary malformed item payloads.
  // Non-array legacy JSON is treated as absent; only an exact string ID
  // qualifies, even if the rest of the array item is malformed.
  const [matched] = await tx
    .select({
      hasQueuedId: sql<boolean>`exists (
        select 1 from jsonb_array_elements(
          case when jsonb_typeof(${chats.queuedPrompts}) = 'array'
            then ${chats.queuedPrompts} else '[]'::jsonb end
        ) as queued_item(item)
        where jsonb_typeof(queued_item.item->'id') = 'string'
          and queued_item.item->>'id' = ${messageId}
      )`,
    })
    .from(chats)
    .where(eq(chats.id, scope.chatId));
  return matched?.hasQueuedId === true;
}

async function queueOrigin(
  tx: ContinuityJournalTx,
  scope: Scope,
  messageId: string,
): Promise<boolean> {
  if (await queuedIdPresent(tx, scope, messageId)) return true;
  const [prior] = await tx
    .select({ id: chatContinuityEvents.commandId })
    .from(chatContinuityEvents)
    .where(
      and(
        eq(chatContinuityEvents.chatId, scope.chatId),
        eq(chatContinuityEvents.commandId, messageId),
        inArray(chatContinuityEvents.kind, [
          "queue_prompt_accepted",
          "queued_prompt_materialized",
        ]),
      ),
    )
    .limit(1);
  return !!prior;
}

/** A staged queue admission cannot rely on legacy's absent interpretation
 * for malformed queue state. Exact live ID or malformed JSON is uncertain. */
async function queueMaterializationStillSelected(
  tx: ContinuityJournalTx,
  scope: Scope,
  messageId: string,
  generation: bigint,
): Promise<boolean> {
  const [state] = await tx
    .select({
      clear: sql<boolean>`(
      ${chats.queuedPrompts} is null or
      (
        jsonb_typeof(${chats.queuedPrompts}) = 'array' and not exists (
          select 1 from jsonb_array_elements(
            case when jsonb_typeof(${chats.queuedPrompts}) = 'array'
              then ${chats.queuedPrompts} else '[]'::jsonb end
          ) as queued_item(item)
          where jsonb_typeof(queued_item.item->'id') is distinct from 'string'
            or queued_item.item->>'id' = ${messageId}
        )
      )
    ) and not exists (
      select 1 from ${chatContinuityEvents} e
      where e.chat_id = ${scope.chatId}
        and e.kind = 'queued_prompt_materialized' and e.version = 2
        and e.sequence < ${generation}
        and not exists (
          select 1 from ${chatIngressAttempts} a
          where a.chat_id = e.chat_id and a.user_message_id = e.command_id
            and a.payload_hash = e.payload_hash and a.mode = 'new'
            and a.status in ('cancelled','completed','failed')
        )
    )`,
    })
    .from(chats)
    .where(eq(chats.id, scope.chatId));
  return state?.clear === true;
}

async function existingUserRow(
  tx: ContinuityJournalTx,
  scope: Scope,
  id: string,
) {
  // Legacy transcript deletion locks messages before updating the chat.
  // We already hold the chat lock. NOWAIT rejects a contending message
  // lock and rolls back rather than waiting in the inverse order.
  const [row] = await tx
    .select({
      id: chatMessages.id,
      chatId: chatMessages.chatId,
      role: chatMessages.role,
    })
    .from(chatMessages)
    .where(
      and(
        eq(chatMessages.id, id),
        eq(chatMessages.chatId, scope.chatId),
        eq(chatMessages.role, "user"),
      ),
    )
    .for("share", { noWait: true });
  return row;
}

/** Bounded projection, not a scan of historical attempts. At most the one
 * open row, exact command/target row, and one prior matching-message row.
 * The unique/partial indexes preserve those invariants independently. */
async function attemptProjection(
  tx: ContinuityJournalTx,
  scope: Scope,
  command: FoundationCommand,
) {
  const byChat = eq(chatIngressAttempts.chatId, scope.chatId);
  const [active] = await tx
    .select()
    .from(chatIngressAttempts)
    .where(
      and(
        byChat,
        sql`${chatIngressAttempts.status} not in ('cancelled','completed','failed')`,
      ),
    )
    .limit(1);
  const rows =
    command.type === "admit"
      ? await tx
          .select()
          .from(chatIngressAttempts)
          .where(
            and(
              byChat,
              or(
                eq(chatIngressAttempts.commandId, command.commandId),
                eq(chatIngressAttempts.attemptId, command.attemptId),
              ),
            ),
          )
          .limit(2)
      : await tx
          .select()
          .from(chatIngressAttempts)
          .where(
            and(byChat, eq(chatIngressAttempts.attemptId, command.attemptId)),
          )
          .limit(1);
  if (command.type === "admit") {
    const [prior] = await tx
      .select()
      .from(chatIngressAttempts)
      .where(
        and(
          byChat,
          eq(chatIngressAttempts.userMessageId, command.userMessageId),
        ),
      )
      .orderBy(asc(chatIngressAttempts.attemptId))
      .limit(1);
    if (prior) rows.push(prior);
  }
  if (active) rows.push(active);
  return {
    currentAttemptId: active?.attemptId ?? null,
    attempts: [
      ...new Map(rows.map((row) => [row.attemptId, row])).values(),
    ].map((row) => rowAttempt(row, scope)),
  };
}

type StagedQueueAdmission = Readonly<{
  message: Parameters<typeof createQueueMaterializationV2Verifier>[1];
  modelId: string | null;
  reasoningEffort: string | null;
  generation: string;
}>;

type StagedQueuePreparation = StagedQueueAdmission &
  Readonly<{
    commandId: string;
    payloadHash: string;
  }>;

type QueueOriginWitness = Readonly<{
  kind: "admit" | "prepare";
  verify: NonNullable<ReturnType<typeof createQueueMaterializationV2Verifier>>;
  generation: string;
  userMessageId: string;
  commandId: string;
  payloadHash: string;
}>;

/** Canonical detached body/settings witness, never a caller-certified digest. */
function makeQueueOriginWitness(
  kind: QueueOriginWitness["kind"],
  scope: Scope,
  inputOrigin: StagedQueueAdmission,
  userMessageId: string,
  commandId: string,
  payloadHash: string,
): QueueOriginWitness | null {
  if (!inputOrigin) return null;
  const origin = { ...inputOrigin };
  if (
    origin.message?.id !== userMessageId ||
    origin.message?.role !== "user" ||
    typeof userMessageId !== "string" ||
    !isBoundedContinuityId(userMessageId) ||
    typeof commandId !== "string" ||
    !isBoundedContinuityId(commandId) ||
    typeof payloadHash !== "string" ||
    !/^[0-9a-f]{64}$/.test(payloadHash) ||
    (origin.modelId !== null && typeof origin.modelId !== "string") ||
    (origin.reasoningEffort !== null &&
      typeof origin.reasoningEffort !== "string") ||
    typeof origin.generation !== "string" ||
    !/^[1-9][0-9]{0,18}$/.test(origin.generation)
  )
    return null;
  const verify = createQueueMaterializationV2Verifier(
    {
      chatId: scope.chatId,
      sessionId: scope.sessionId,
      userId: scope.tenantId,
      ownershipEpoch: scope.ownershipEpoch,
    },
    origin.message,
    origin.modelId,
    origin.reasoningEffort,
  );
  return verify
    ? {
        kind,
        verify,
        generation: origin.generation,
        userMessageId,
        commandId,
        payloadHash,
      }
    : null;
}

/** Only the already-held authoritative transaction may certify this witness
 * against the exact current attempt and the surviving immutable receipt. */
async function verifiesQueueAttempt(
  tx: ContinuityJournalTx,
  scope: Scope,
  witness: QueueOriginWitness,
  target: Attempt,
): Promise<boolean> {
  if (
    target.mode !== "new" ||
    target.userMessageId !== witness.userMessageId ||
    target.commandId !== witness.commandId ||
    target.payloadHash !== witness.payloadHash
  )
    return false;
  const receipt = await witness.verify(tx, {
    chatId: scope.chatId,
    sessionId: scope.sessionId,
    userId: scope.tenantId,
    ownershipEpoch: scope.ownershipEpoch,
  });
  return (
    !!receipt &&
    receipt.version === 2 &&
    receipt.userMessageId === target.userMessageId &&
    receipt.digest === target.payloadHash &&
    receipt.generation === witness.generation &&
    (await queueMaterializationStillSelected(
      tx,
      scope,
      target.userMessageId,
      BigInt(receipt.generation),
    ))
  );
}

/** Admission evidence only. The same existing ledger and CAS serialize
 * direct and staged queue intents. Neither this wrapper nor its outcomes
 * authorize prepare, release selection, dispatch or gate claims. */
export async function admitStagedQueueIngressFoundation(
  db: Db,
  inputCommand: Extract<Command, { type: "admit" }>,
  proof: EligibilityProof,
  inputOrigin: StagedQueueAdmission,
): Promise<Result> {
  // Take private snapshots before transaction setup or the first await.
  // Readonly types do not freeze an input held by the caller.
  const command = { ...inputCommand, scope: { ...inputCommand.scope } };
  if (command.type !== "admit" || command.mode !== "new")
    return { outcome: "invalid" };
  const witness = makeQueueOriginWitness(
    "admit",
    command.scope,
    inputOrigin,
    command.userMessageId,
    command.commandId,
    command.payloadHash,
  );
  if (!witness) return { outcome: "invalid" };
  return applyFoundation(db, command, proof, undefined, witness);
}

/** Preparation evidence only, against the exact admitted queue attempt.
 * This staged fixture entry point cannot reserve or dispatch any Workflow.
 * Direct reserve/effect paths continue to reject every queue-origin fact. */
export async function prepareStagedQueueIngressFoundation(
  db: Db,
  inputCommand: Prepare,
  proof: EligibilityProof,
  inputOrigin: StagedQueuePreparation,
): Promise<Result> {
  const command = { ...inputCommand, scope: { ...inputCommand.scope } };
  if (command.type !== "prepare" || !inputOrigin) return { outcome: "invalid" };
  const origin = { ...inputOrigin };
  const witness = makeQueueOriginWitness(
    "prepare",
    command.scope,
    origin,
    origin.message?.id,
    origin.commandId,
    origin.payloadHash,
  );
  if (!witness) return { outcome: "invalid" };
  return applyFoundation(db, command, proof, undefined, witness);
}

/** Actual transaction/CAS foundation for fixture evaluation only. No new
 * legacy chat status, stream, queue, journal event or message is written.
 * A reserve/gate outcome here is synthetic state, not permission to call
 * any external service. No retained-Hook protocol can enter this adapter. */
export async function applyIngressFoundation(
  db: Db,
  command: FoundationCommand,
  proof: EligibilityProof,
  releaseWitness?: IngressReleaseWitness,
): Promise<Result> {
  return applyFoundation(db, command, proof, releaseWitness);
}

async function applyFoundation(
  db: Db,
  inputCommand: FoundationCommand,
  inputProof: EligibilityProof,
  inputReleaseWitness?: IngressReleaseWitness,
  queueWitness?: QueueOriginWitness,
): Promise<Result> {
  // All command/proof/witness fields are scalar except scope. Snapshot
  // those private inputs before any await, for direct and staged paths.
  const command = { ...inputCommand, scope: { ...inputCommand.scope } };
  const proof = { ...inputProof };
  const releaseWitness = inputReleaseWitness && {
    ...inputReleaseWitness,
    scope: { ...inputReleaseWitness.scope },
  };
  // Bound every identifier used in an attempt DB lookup before SQL. The
  // authenticated owner/session/chat scope itself is supplied by the caller.
  if (
    (queueWitness && queueWitness.kind !== command.type) ||
    typeof command.attemptId !== "string" ||
    !isBoundedContinuityId(command.attemptId) ||
    (command.type === "admit" &&
      (typeof command.commandId !== "string" ||
        typeof command.userMessageId !== "string" ||
        !isBoundedContinuityId(command.commandId) ||
        !isBoundedContinuityId(command.userMessageId)))
  )
    return { outcome: "invalid" };
  return db.transaction(async (tx) => {
    const locked = await lockScope(tx, command.scope);
    if (!locked) return { outcome: "not_found" };
    const [head] = await tx
      .select()
      .from(chatIngressAttemptHeads)
      .where(eq(chatIngressAttemptHeads.chatId, command.scope.chatId));
    if (
      !head ||
      !matchingOwner(head, command.scope) ||
      head.ownershipEpoch !== command.scope.ownershipEpoch
    )
      return { outcome: "not_found" };
    const scope = scopeOf(head);
    const revision = numberRevision(head);
    const unchanged = (outcome: Outcome): Result => ({ outcome, revision });
    const projection = await attemptProjection(tx, scope, command);
    const snapshot: Snapshot = {
      scope,
      revision,
      eligibleInteractive:
        locked.session.kind === "interactive" &&
        locked.session.status !== "archived" &&
        !locked.session.readOnlyGithub &&
        proof.allowed &&
        proof.plan === locked.owner.plan &&
        proof.isAdmin === locked.owner.isAdmin,
      legacyStreamId:
        locked.chat.activeStreamId ??
        (liveStatuses.has(locked.chat.status) ? "legacy-startup" : null),
      ...projection,
    };
    const target = snapshot.attempts.find((a) => a.id === command.attemptId);
    // Release-bound reservations are a distinct staged version only. Never
    // apply an asserted release witness to an ordinary legacy reservation or
    // allow a marked effect command to fall back when its witness is absent.
    // User Stop is not a worker effect authorization and stays unchanged.
    if (
      command.type === "reserve_dispatch" ||
      command.type === "dispatch_unknown" ||
      command.type === "observe_run" ||
      command.type === "claim_gate" ||
      command.type === "terminal"
    ) {
      const stored =
        target?.reservationId ??
        (command.type === "reserve_dispatch"
          ? command.reservationId
          : undefined);
      if (
        isReleaseBoundIngressReservation(stored) ||
        releaseWitness !== undefined
      ) {
        if (
          !target ||
          typeof stored !== "string" ||
          command.reservationId !== stored ||
          !isReleaseBoundIngressReservation(stored) ||
          !matchesIngressReleaseWitness(releaseWitness, scope, target, stored)
        )
          return unchanged("conflict");
      }
    }
    let modeled: Command;
    if (command.type === "prepare") {
      // Evaluate all scope/entitlement/CAS guards before a message row lock.
      const provisional: Command = {
        ...command,
        row: {
          id: target?.userMessageId ?? "",
          chatId: scope.chatId,
          role: "user",
        },
        provenance: "existing",
      };
      const decision = evaluateIngress(snapshot, provisional);
      if (queueWitness?.kind === "prepare") {
        // A lost commit acknowledgement can recover only this exact current
        // preparation. Do not return a staged proof for a terminal, replaced
        // or effect-capable attempt, or after eligibility/legacy ownership
        // changed. The old expected revision is exactly one behind commit.
        const retry =
          !!target &&
          target.status === "prepared" &&
          target.prepared &&
          target.reservationId === null &&
          target.runId === null &&
          target.gateId === null &&
          target.id === snapshot.currentAttemptId &&
          revision > 0 &&
          command.expectedRevision === revision - 1 &&
          snapshot.eligibleInteractive &&
          snapshot.legacyStreamId === null;
        if (decision.outcome !== "prepared" && !retry)
          return unchanged(
            decision.outcome === "receipt" ? "conflict" : decision.outcome,
          );
        if (
          !target ||
          !(await verifiesQueueAttempt(tx, scope, queueWitness, target))
        )
          return unchanged("conflict");
        if (retry)
          return { outcome: "receipt", revision, attemptId: target.id };
        modeled = provisional;
      } else {
        if (decision.outcome !== "prepared")
          return {
            outcome: decision.outcome,
            revision,
            attemptId: decision.attemptId,
          };
        if (!target) throw new Error("Ingress prepare target missing");
        const row = await existingUserRow(tx, scope, target.userMessageId);
        if (!row || (await queueOrigin(tx, scope, target.userMessageId)))
          return unchanged("conflict");
        // This proves a scoped existing row only, never direct insertion or
        // prior origin. The attempted adapter has no materialization event.
        modeled = { ...command, row, provenance: "existing" };
      }
    } else if (command.type === "reserve_dispatch") {
      modeled = { ...command, protocol: { kind: "unverified" } };
    } else {
      modeled = command;
    }
    const decision = evaluateIngress(snapshot, modeled);
    // The V2 producer refuses every previous attempt for this user ID,
    // and its journal identity survives row deletion. Thus the immutable
    // verified digest is also the staged attempt's payloadHash; a separate
    // origin ledger would split admission authority. Legacy direct calls
    // must not obtain a receipt for this staged origin, even on a retry.
    if (
      command.type === "admit" &&
      (decision.outcome === "accepted" || decision.outcome === "receipt")
    ) {
      if (queueWitness?.kind === "admit") {
        if (!snapshot.eligibleInteractive || snapshot.legacyStreamId !== null)
          return unchanged("conflict");
        const admitted = decision.snapshot.attempts.find(
          (attempt) => attempt.id === decision.attemptId,
        );
        if (
          !admitted ||
          admitted.userMessageId !== command.userMessageId ||
          admitted.payloadHash !== command.payloadHash ||
          admitted.commandId !== command.commandId ||
          (decision.outcome === "accepted" &&
            admitted.id !== command.attemptId) ||
          !(await verifiesQueueAttempt(tx, scope, queueWitness, admitted))
        )
          return unchanged("conflict");
      } else if (await queueOrigin(tx, scope, command.userMessageId)) {
        return unchanged("conflict");
      }
    }
    if (decision.snapshot === snapshot)
      return {
        outcome: decision.outcome,
        revision,
        attemptId: decision.attemptId,
      };
    if (
      decision.outcome === "dispatch_reserved" ||
      decision.outcome === "gate_claimed"
    ) {
      if (!target) throw new Error("Ingress effect target missing");
      const row = await existingUserRow(tx, scope, target.userMessageId);
      if (!row || (await queueOrigin(tx, scope, target.userMessageId)))
        return unchanged("conflict");
    }
    const after = decision.snapshot.attempts.find(
      (a) => a.id === decision.attemptId,
    );
    if (
      !after ||
      decision.snapshot.revision !== revision + 1 ||
      !Number.isSafeInteger(decision.snapshot.revision)
    )
      throw new Error("Invalid ingress foundation transition");
    if (decision.outcome === "accepted") {
      const [inserted] = await tx
        .insert(chatIngressAttempts)
        .values({
          chatId: scope.chatId,
          attemptId: after.id,
          commandId: after.commandId,
          userMessageId: after.userMessageId,
          payloadHash: after.payloadHash,
          mode: after.mode,
          status: after.status,
          prepared: after.prepared,
        })
        .returning({ id: chatIngressAttempts.attemptId });
      if (!inserted) throw new Error("Ingress acceptance was not applied");
    } else {
      const [updated] = await tx
        .update(chatIngressAttempts)
        .set({
          status: after.status,
          prepared: after.prepared,
          reservationId: after.reservationId,
          runId: after.runId,
          gateId: after.gateId,
          hookRecoveryInvalidated: after.hookRecoveryInvalidated,
        })
        .where(
          and(
            eq(chatIngressAttempts.chatId, scope.chatId),
            eq(chatIngressAttempts.attemptId, after.id),
          ),
        )
        .returning({ id: chatIngressAttempts.attemptId });
      if (!updated) throw new Error("Ingress attempt update was not applied");
    }
    const [advanced] = await tx
      .update(chatIngressAttemptHeads)
      .set({
        revision: BigInt(decision.snapshot.revision),
      })
      .where(
        and(
          eq(chatIngressAttemptHeads.chatId, scope.chatId),
          eq(chatIngressAttemptHeads.ownershipEpoch, scope.ownershipEpoch),
          eq(chatIngressAttemptHeads.revision, head.revision),
        ),
      )
      .returning({ revision: chatIngressAttemptHeads.revision });
    if (!advanced || advanced.revision !== BigInt(decision.snapshot.revision))
      throw new Error("Ingress foundation CAS was not applied");
    return {
      outcome: decision.outcome,
      revision: decision.snapshot.revision,
      attemptId: after.id,
    };
  });
}
