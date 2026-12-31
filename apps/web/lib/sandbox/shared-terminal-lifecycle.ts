import "server-only";

import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { db } from "@/lib/db/client";
import type { DrizzleClient } from "@/lib/db/client-impl";
import {
  automationRuns,
  chats,
  prReviewRuns,
  sandboxAdmissions,
  sessions,
  users,
} from "@/lib/db/schema";
import type {
  BoxdLifecycleClaimScope,
  BoxdSharedTerminalActivityProof,
} from "@/lib/db/sessions";
import { normalizePlanId } from "@/lib/billing/plans";
import { getSandboxPlanPolicy } from "@/lib/billing/sandbox-limits";
import { isSharedTerminalMachineEligible } from "./verified-cleanup-core";

const terminalPrefix = "lifecycle-boxd-v2:last-worker:";
export function createSharedTerminalLifecycleRunId() {
  return terminalPrefix + Date.now() + ":" + crypto.randomUUID();
}

export type SharedTerminalEvent = {
  sessionId: string;
  userId: string;
  machineId: string;
  chatId: string;
  workflowRunId: string;
  lifecycleVersion: number;
  terminalActivity?: BoxdSharedTerminalActivityProof;
};
type MachineScope = Pick<
  SharedTerminalEvent,
  "sessionId" | "userId" | "machineId"
>;
type Tx = Parameters<Parameters<DrizzleClient["transaction"]>[0]>[0];

const fields = {
  id: sessions.id,
  status: sessions.status,
  state: sessions.sandboxState,
  lifecycleState: sessions.lifecycleState,
  lifecycleVersion: sessions.lifecycleVersion,
  lifecycleRunId: sessions.lifecycleRunId,
  provisioning: sessions.sandboxProvisioningRunId,
  writer: sessions.activeSandboxCommand,
  lastActivity: sql<string | null>`${sessions.lastActivityAt}::text`,
  deadline: sql<string | null>`${sessions.hibernateAfter}::text`,
};
const liveStatuses = ["queued", "running", "sleeping", "resuming"] as const;

function machineReference(scope: MachineScope) {
  return and(
    sql`${sessions.sandboxState}->>'type' = 'boxd'`,
    sql`${sessions.sandboxState}->>'machineId' = ${scope.machineId}`,
  );
}

function deletionPermitted(machineId: string) {
  return isSharedTerminalMachineEligible(process.env, machineId);
}
function classifyOwner(owner: { plan: string; isAdmin: boolean } | undefined) {
  const plan = normalizePlanId(owner?.plan);
  if (!owner || !plan) return "skipped" as const;
  if (owner.isAdmin || !getSandboxPlanPolicy(plan).sharedVm)
    return "not-shared" as const;
  return "shared" as const;
}
/** Called before the group lock in both actual cleanup transactions. */
export async function lockSharedTerminalCleanupOwner(
  tx: Tx,
  scope: MachineScope,
) {
  if (!deletionPermitted(scope.machineId)) return "gate-disabled" as const;
  const [owner] = await tx
    .select({ plan: users.plan, isAdmin: users.isAdmin })
    .from(users)
    .where(eq(users.id, scope.userId))
    .for("update");
  return classifyOwner(owner);
}

/** A scheduling claim, not a provider-deletion authorization. Keep the owner
 * lock before session locks, matching admission, and never infer that an
 * aged writer or unresolved launch is gone. */
async function lockIdleSharedWorkspace(tx: Tx, scope: MachineScope) {
  const status = await lockSharedTerminalCleanupOwner(tx, scope);
  if (status !== "shared") return { status };
  const reference = machineReference(scope);
  const group = await tx
    .select(fields)
    .from(sessions)
    .where(and(eq(sessions.userId, scope.userId), reference))
    .orderBy(sessions.id)
    .for("update");
  const target = group.find((row) => row.id === scope.sessionId);
  const machineName =
    target?.state?.type === "boxd" ? target.state.machineName : undefined;
  if (
    !target ||
    target.status === "archived" ||
    target.lifecycleState !== "active" ||
    target.state?.type !== "boxd" ||
    !machineName ||
    group.some(
      (row) =>
        row.state?.type !== "boxd" ||
        row.state.machineName !== machineName ||
        ("sandboxId" in row.state &&
          row.state.sandboxId &&
          row.state.sandboxId !== scope.machineId) ||
        row.writer ||
        row.provisioning ||
        (row.lifecycleState !== "active" &&
          row.lifecycleState !== "archived") ||
        (row.lifecycleRunId &&
          !row.lifecycleRunId.startsWith("lifecycle-boxd-v2:")),
    )
  )
    return { status: "skipped" } as const;

  if (
    await hasSharedTerminalConsumerConflict(
      tx,
      scope,
      machineName,
      group.map((row) => row.id),
    )
  )
    return { status: "skipped" } as const;
  return { status: "idle", group, target } as const;
}

/** Runs only after the calling transaction owns the user and exact workspace
 * member locks. No nested transaction or provider reads. */
export async function hasSharedTerminalConsumerConflict(
  tx: Tx,
  scope: MachineScope,
  machineName: string,
  ids: string[],
) {
  const reference = machineReference(scope);
  const [aliasConflict] = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        sql`${sessions.sandboxState}->>'type' = 'boxd'`,
        or(
          reference,
          sql`${sessions.sandboxState}->>'sandboxId' = ${scope.machineId}`,
          sql`${sessions.sandboxState}->>'machineName' = ${machineName}`,
        ),
        or(
          ne(sessions.userId, scope.userId),
          sql`${sessions.sandboxState}->>'machineId' IS DISTINCT FROM ${scope.machineId}`,
        ),
      ),
    )
    .limit(1);
  if (aliasConflict) return true;

  const [busyChat] = await tx
    .select({ id: chats.id })
    .from(chats)
    .where(
      and(
        inArray(chats.sessionId, ids),
        or(
          isNotNull(chats.activeStreamId),
          inArray(chats.status, [...liveStatuses]),
          sql<boolean>`case when jsonb_typeof(${chats.queuedPrompts}) = 'array' then jsonb_array_length(${chats.queuedPrompts}) > 0 else ${chats.queuedPrompts} is not null end`,
        ),
      ),
    )
    .limit(1);
  if (busyChat) return true;
  const [admission, automation, review] = await Promise.all([
    tx
      .select({ id: sandboxAdmissions.id })
      .from(sandboxAdmissions)
      .where(inArray(sandboxAdmissions.sessionId, ids))
      .limit(1),
    tx
      .select({ id: automationRuns.id })
      .from(automationRuns)
      .where(
        and(
          inArray(automationRuns.sessionId, ids),
          inArray(automationRuns.status, ["queued", "running"]),
        ),
      )
      .limit(1),
    tx
      .select({ id: prReviewRuns.id })
      .from(prReviewRuns)
      .where(
        and(
          inArray(prReviewRuns.sessionId, ids),
          inArray(prReviewRuns.status, ["queued", "running"]),
        ),
      )
      .limit(1),
  ]);
  if (admission.length || automation.length || review.length) return true;
  return false;
}

function sameActivityEvidence(
  current: BoxdSharedTerminalActivityProof,
  expected: BoxdSharedTerminalActivityProof,
) {
  return (
    current.length === expected.length &&
    current.every((row) =>
      expected.some(
        (old) =>
          old.id === row.id &&
          old.lifecycleVersion === row.lifecycleVersion &&
          old.lastActivity === row.lastActivity &&
          old.deadline === row.deadline,
      ),
    )
  );
}

/** Re-read exact activity/deadline and known durable consumers inside the
 * caller's already owner+group-locked cleanup transaction. A newer manual
 * operation that ended before the claim still invalidates immediate cleanup. */
export async function hasSharedTerminalCleanupConflict(
  tx: Tx,
  scope: MachineScope,
  machineName: string,
  lockedIds: readonly string[],
  expected: BoxdSharedTerminalActivityProof,
) {
  if (
    !deletionPermitted(scope.machineId) ||
    lockedIds.length !== expected.length ||
    lockedIds.some((id) => !expected.some((row) => row.id === id))
  )
    return true;
  const rows = await tx
    .select({
      id: sessions.id,
      lifecycleVersion: sessions.lifecycleVersion,
      lastActivity: fields.lastActivity,
      deadline: fields.deadline,
      state: sessions.sandboxState,
    })
    .from(sessions)
    .where(and(eq(sessions.userId, scope.userId), machineReference(scope)));
  if (
    !sameActivityEvidence(rows, expected) ||
    rows.some(
      (row) =>
        row.state?.type !== "boxd" ||
        row.state.machineName !== machineName ||
        ("sandboxId" in row.state &&
          row.state.sandboxId &&
          row.state.sandboxId !== scope.machineId),
    )
  )
    return true;
  return hasSharedTerminalConsumerConflict(tx, scope, machineName, [
    ...lockedIds,
  ]);
}

/** Capture a single statement's exact workspace activity while the originating
 * run still owns its stream. The Workflow step persists this evidence before
 * settlement; Stop captures it before issuing cancellation. Never acquire it
 * from a delayed terminal event, a lastSettledStreamId, or a mutable timestamp.
 * No provider contact or locks are necessary: the claim later compares all
 * members under the owner/group lock. */
export async function captureSharedTerminalBeforeSettlement(
  event: Omit<SharedTerminalEvent, "terminalActivity">,
): Promise<BoxdSharedTerminalActivityProof | null> {
  if (
    !deletionPermitted(event.machineId) ||
    !Number.isSafeInteger(event.lifecycleVersion) ||
    event.lifecycleVersion < 0
  )
    return null;
  const activity = await db
    .select({
      id: sessions.id,
      lifecycleVersion: sessions.lifecycleVersion,
      lastActivity: fields.lastActivity,
      deadline: fields.deadline,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.userId, event.userId),
        machineReference(event),
        exists(
          db
            .select({ id: chats.id })
            .from(chats)
            .where(
              and(
                eq(chats.id, event.chatId),
                eq(chats.sessionId, event.sessionId),
                eq(chats.activeStreamId, event.workflowRunId),
              ),
            ),
        ),
      ),
    )
    .orderBy(sessions.id);
  return activity.some(
    (row) =>
      row.id === event.sessionId &&
      row.lifecycleVersion === event.lifecycleVersion &&
      row.lastActivity !== null &&
      row.deadline !== null,
  ) &&
    activity.every((row) => row.lastActivity !== null && row.deadline !== null)
    ? activity
    : null;
}

export async function claimSharedTerminalLifecycleCandidate(
  event: SharedTerminalEvent,
  runId: string,
) {
  if (
    !runId.startsWith(terminalPrefix) ||
    !event.machineId ||
    !Number.isSafeInteger(event.lifecycleVersion) ||
    event.lifecycleVersion < 0
  )
    return { status: "skipped" } as const;
  if (!deletionPermitted(event.machineId)) {
    // Preserve higher plans' existing scheduler without contending on a write
    // lock while ordinary verified deletion is off.
    const [owner] = await db
      .select({ plan: users.plan, isAdmin: users.isAdmin })
      .from(users)
      .where(eq(users.id, event.userId))
      .limit(1);
    const status = classifyOwner(owner);
    return { status: status === "shared" ? "gate-disabled" : status } as const;
  }
  return db.transaction(async (tx) => {
    const result = await lockIdleSharedWorkspace(tx, event);
    if (result.status !== "idle") return result;
    const { group, target } = result;
    if (
      target.lifecycleVersion !== event.lifecycleVersion ||
      group.some((row) => row.lifecycleRunId?.startsWith(terminalPrefix))
    )
      return { status: "skipped" } as const;
    const [settled] = await tx
      .select({ id: chats.id })
      .from(chats)
      .where(
        and(
          eq(chats.id, event.chatId),
          eq(chats.sessionId, event.sessionId),
          eq(chats.lastSettledStreamId, event.workflowRunId),
          inArray(chats.status, ["completed", "failed", "cancelled"]),
        ),
      )
      .limit(1);
    if (!settled) return { status: "skipped" } as const;
    // The terminal event's immutable pre-settlement snapshot—not a newly
    // sampled group or the mutable chat status timestamp—must match exactly.
    // Missing evidence preserves the normal inactivity deadline.
    if (
      !event.terminalActivity ||
      !sameActivityEvidence(group, event.terminalActivity)
    )
      return { status: "activity-newer" } as const;

    // Never remove an existing scheduler to make room for this immediate
    // candidate. A sleeping owner needs a durable wake protocol; this slice
    // can use only a genuinely empty active alias slot.
    const candidate = group.find(
      (row) =>
        row.status !== "archived" &&
        row.lifecycleState === "active" &&
        row.lifecycleRunId === null,
    );
    if (!candidate) return { status: "scheduler-retained" } as const;
    const written = await tx
      .update(sessions)
      .set({ lifecycleRunId: runId })
      .where(
        and(
          eq(sessions.userId, event.userId),
          machineReference(event),
          eq(sessions.id, candidate.id),
          isNull(sessions.lifecycleRunId),
        ),
      )
      .returning({ id: sessions.id });
    if (written.length !== 1 || written[0]?.id !== candidate.id)
      throw new Error("Shared terminal cleanup candidate membership changed");
    const scope: BoxdLifecycleClaimScope = {
      userId: event.userId,
      machineId: event.machineId,
      lifecycleVersion: candidate.lifecycleVersion,
      sharedTerminalActivity: group.map((row) => ({
        id: row.id,
        lifecycleVersion: row.lifecycleVersion,
        lastActivity: row.lastActivity,
        deadline: row.deadline,
      })),
    };
    return { status: "claimed", sessionId: candidate.id, scope } as const;
  });
}

/** Recheck all known durable consumers before immediate scheduling work. The
 * verified cleanup gate and process-quiescence/backup requirements are still
 * required independently; this is not proof of provider idleness. */
export async function isSharedTerminalLifecycleCandidateCurrent(
  sessionId: string,
  runId: string,
  scope: BoxdLifecycleClaimScope,
) {
  if (
    !runId.startsWith(terminalPrefix) ||
    !scope.sharedTerminalActivity ||
    !deletionPermitted(scope.machineId)
  )
    return false;
  const expected = scope.sharedTerminalActivity;
  return db.transaction(async (tx) => {
    const result = await lockIdleSharedWorkspace(tx, { sessionId, ...scope });
    return (
      result.status === "idle" &&
      result.target.lifecycleVersion === scope.lifecycleVersion &&
      result.target.lifecycleRunId === runId &&
      sameActivityEvidence(result.group, expected) &&
      result.group.every(
        (row) =>
          row.id === sessionId ||
          !row.lifecycleRunId?.startsWith(terminalPrefix),
      )
    );
  });
}
