import "server-only";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { confirmLegacyDeletedBoxdReference } from "@entry-agents/sandbox";
import { db } from "@/lib/db/client";
import type { DrizzleClient } from "@/lib/db/client-impl";
import { chats, sandboxAdmissions, sessions, users } from "@/lib/db/schema";
import { clearSandboxResumeState } from "./utils";

export type ScheduledLegacyDeletedReference = {
  kind: "legacy-deleted-reference";
  sessionId: string;
  userId: string;
  machineId: string;
  machineName: string;
  lifecycleVersion: number;
};

const MIN_IDLE_MS = 25 * 60_000;
const HISTORY_MS = 30 * 86400_000;
type Transaction = Parameters<Parameters<DrizzleClient["transaction"]>[0]>[0];

/**
 * Reconcile an externally deleted legacy machine without requiring a new
 * archive or issuing another DELETE. Provider proof occurs outside the
 * transaction; an exact owner-first locked reread fences publication. An
 * ambiguous or absent record is never treated as deletion.
 */
export async function settleLegacyDeletedReference(
  scheduled: ScheduledLegacyDeletedReference,
): Promise<boolean> {
  const { machineId, machineName, userId, sessionId, lifecycleVersion } =
    scheduled;
  const host = process.env.ENTRY_HOSTING_BOXD_MACHINE_ID?.trim();
  if (!host || !machineId || !machineName || machineId === host) return false;

  const whereMachine = and(
    eq(sessions.userId, userId),
    sql`${sessions.sandboxState}->>'type' = 'boxd'`,
    sql`${sessions.sandboxState}->>'machineId' = ${machineId}`,
  );
  const fields = {
    id: sessions.id,
    status: sessions.status,
    projectId: sessions.projectId,
    sandboxState: sessions.sandboxState,
    lifecycleState: sessions.lifecycleState,
    lifecycleVersion: sessions.lifecycleVersion,
    lifecycleRunId: sessions.lifecycleRunId,
    activeSandboxCommand: sessions.activeSandboxCommand,
    sandboxProvisioningRunId: sessions.sandboxProvisioningRunId,
    lastActivityAt: sessions.lastActivityAt,
    updatedAt: sessions.updatedAt,
    createdAt: sessions.createdAt,
    snapshotUrl: sessions.snapshotUrl,
    snapshotSizeBytes: sessions.snapshotSizeBytes,
    snapshotCreatedAt: sessions.snapshotCreatedAt,
  };
  const readGroup = async (tx: Transaction) => {
    const [owner] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
      .for("update");
    if (!owner) return null;
    const rows = await tx
      .select(fields)
      .from(sessions)
      .where(whereMachine)
      .orderBy(sessions.id)
      .for("update");
    // Only the precise single-owner stale aggregate state is exceptional.
    // Sharing/alias groups keep the original running-status restriction.
    const runningHibernated =
      rows.length === 1 &&
      rows[0]?.status === "running" &&
      rows[0]?.lifecycleState === "hibernated";
    const now = Date.now();
    if (
      rows.length > 256 ||
      !rows.some(
        (row) =>
          row.id === sessionId && row.lifecycleVersion === lifecycleVersion,
      ) ||
      rows.some((row) => {
        const state = row.sandboxState;
        const lastActivity = row.lastActivityAt?.getTime() ?? 0;
        const updated = row.updatedAt.getTime();
        const created = row.createdAt.getTime();
        return (
          state?.type !== "boxd" ||
          state.machineId !== machineId ||
          state.machineName !== machineName ||
          ("sandboxId" in state &&
            state.sandboxId &&
            state.sandboxId !== machineId) ||
          (row.status === "running" && !runningHibernated) ||
          row.activeSandboxCommand ||
          row.sandboxProvisioningRunId ||
          row.lifecycleRunId ||
          ["hibernating", "restoring", "migrating", "provisioning"].includes(
            row.lifecycleState ?? "",
          ) ||
          ![lastActivity, updated, created].every(Number.isFinite) ||
          now - Math.max(lastActivity, updated, created) < MIN_IDLE_MS
        );
      })
    )
      return null;
    const [alias] = await tx
      .select({ conflict: sql<boolean>`true` })
      .from(sessions)
      .where(
        and(
          sql`${sessions.sandboxState}->>'type' = 'boxd'`,
          or(
            sql`${sessions.sandboxState}->>'machineId' = ${machineId}`,
            sql`${sessions.sandboxState}->>'sandboxId' = ${machineId}`,
            sql`${sessions.sandboxState}->>'machineName' = ${machineName}`,
          ),
          or(
            sql`${sessions.userId} <> ${userId}`,
            sql`${sessions.sandboxState}->>'machineId' IS DISTINCT FROM ${machineId}`,
          ),
        ),
      )
      .limit(1);
    if (alias) return null;
    const ids = rows.map((row) => row.id);
    const [reservation] = await tx
      .select({ id: sandboxAdmissions.id })
      .from(sandboxAdmissions)
      .where(inArray(sandboxAdmissions.sessionId, ids))
      .limit(1);
    if (reservation) return null;
    // For the newly admitted stale aggregate, lock every bounded child
    // chat and retain its exact terminal evidence through provider proof.
    // The session FOR UPDATE above also fences new FK-linked chat insertion.
    // A current owner can never be inferred terminal from the session label.
    if (runningHibernated) {
      const terminalChats = await tx
        .select({
          id: chats.id,
          status: chats.status,
          activeStreamId: chats.activeStreamId,
          lastSettledStreamId: chats.lastSettledStreamId,
          runStatusUpdatedAt: chats.runStatusUpdatedAt,
          assistantCheckpointRevision: chats.assistantCheckpointRevision,
        })
        .from(chats)
        .where(eq(chats.sessionId, sessionId))
        .orderBy(chats.id)
        .limit(257)
        .for("update");
      if (
        terminalChats.length > 256 ||
        !terminalChats.some((chat) =>
          ["completed", "failed", "cancelled"].includes(chat.status),
        ) ||
        terminalChats.some(
          (chat) =>
            chat.activeStreamId !== null ||
            !["idle", "completed", "failed", "cancelled"].includes(chat.status),
        )
      )
        return null;
      return { rows, terminalChats };
    }
    const [active] = await tx
      .select({ id: chats.id })
      .from(chats)
      .where(
        and(
          inArray(chats.sessionId, ids),
          or(
            sql`${chats.activeStreamId} IS NOT NULL`,
            inArray(chats.status, [
              "queued",
              "running",
              "sleeping",
              "resuming",
            ]),
          ),
        ),
      )
      .limit(1);
    return active ? null : { rows, terminalChats: null };
  };
  const before = await db.transaction(readGroup);
  if (!before) return false;
  const since = Math.max(
    Date.now() - HISTORY_MS,
    before.rows.reduce(
      (oldest, row) => Math.min(oldest, row.createdAt.getTime()),
      Date.now(),
    ),
  );
  if (
    !(await confirmLegacyDeletedBoxdReference({
      machineId,
      machineName,
      since,
    }))
  )
    return false;
  return db.transaction(async (tx) => {
    const current = await readGroup(tx);
    if (!current || JSON.stringify(current) !== JSON.stringify(before))
      return false;
    for (const row of current.rows) {
      const changed = await tx
        .update(sessions)
        .set({
          sandboxState: clearSandboxResumeState(row.sandboxState),
          lifecycleVersion: row.lifecycleVersion + 1,
          // Fence an existing provisioning claimant that compares updatedAt
          // at JS millisecond precision. Do not fake fresh user activity.
          updatedAt: sql`${sessions.updatedAt} + interval '1 millisecond'`,
          lifecycleState: row.status === "archived" ? "archived" : "hibernated",
          lifecycleError: null,
          sandboxExpiresAt: null,
          hibernateAfter: null,
        })
        .where(
          and(
            whereMachine,
            eq(sessions.id, row.id),
            eq(sessions.lifecycleVersion, row.lifecycleVersion),
          ),
        )
        .returning({ id: sessions.id });
      if (changed.length !== 1 || changed[0]?.id !== row.id)
        throw new Error("Legacy Boxd reference changed during reconciliation");
    }
    return true;
  });
}
