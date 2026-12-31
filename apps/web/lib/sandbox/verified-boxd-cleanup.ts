import "server-only";
import {
  connectSandbox,
  inspectExistingBoxdMachine,
  prepareVerifiedExistingBoxdDeletion,
  confirmVerifiedExistingBoxdDeletion,
  encodeVerifiedDeleteReceipt,
  decodeVerifiedDeleteReceipt,
  matchesVerifiedDeleteArchive,
  type Sandbox,
} from "@entry-agents/sandbox";
import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import type { DrizzleClient } from "@/lib/db/client-impl";
import { chats, sandboxAdmissions, sessions, users } from "@/lib/db/schema";
import { getSessionById } from "@/lib/db/sessions";
import {
  saveVerifiedSandboxWorkspaceToR2,
  verifyPreviousMachineArchive,
} from "./r2-sandbox-io";
import { clearSandboxResumeState } from "./utils";
import {
  isVerifiedDeleteEnabled,
  hasActiveWorkspaceWriter,
  runVerifiedCleanup,
  VerifiedDeleteDisabledError,
} from "./verified-cleanup-core";

export { VerifiedDeleteDisabledError } from "./verified-cleanup-core";

/** Durable cleanup claim shared by all sessions referencing the same physical VM. */
export async function cleanupBoxdWorkspace(
  sessionId: string,
  options?: {
    requireArchived?: boolean;
    /** Bind an external cleanup request to the machine it actually selected. */
    expectedMachineId?: string;
    /** Durable lifecycle caller's exact snapshot and lease, as observed by
     * its scoped evaluator. Cannot authorize a sibling or replacement. */
    expectedLifecycle?: {
      userId: string;
      runId: string;
      lifecycleVersion: number;
      /** Immediate shared-plan cleanup must recheck its original activity and
       * durable consumers inside the actual claim/receipt transaction. */
      sharedTerminalActivity?: import("@/lib/db/sessions").BoxdSharedTerminalActivityProof;
    };
    /** Admission may settle an already-dispatched exact marker only. */
    settleOnly?: {
      userId: string;
      marker: string;
      machineName: string;
      group: readonly { id: string; lifecycleVersion: number }[];
    };
  },
): Promise<boolean> {
  const session = await getSessionById(sessionId, { omitCachedDiff: true });
  const state = session?.sandboxState;
  if (
    !session ||
    state?.type !== "boxd" ||
    !("machineId" in state) ||
    !state.machineId
  )
    return false;
  // An external caller may have resolved the session through an older machine
  // ID. Never let the subsequent session reread retarget a destructive action.
  if (
    options?.expectedMachineId !== undefined &&
    state.machineId !== options.expectedMachineId
  )
    return false;
  const expectedLifecycle = options?.expectedLifecycle;
  const isSharedTerminal =
    expectedLifecycle?.runId.startsWith("lifecycle-boxd-v2:last-worker:") ===
    true;
  if (isSharedTerminal !== Boolean(expectedLifecycle?.sharedTerminalActivity))
    return false;
  if (
    expectedLifecycle &&
    (!options?.expectedMachineId ||
      session.userId !== expectedLifecycle.userId ||
      session.lifecycleRunId !== expectedLifecycle.runId ||
      session.lifecycleVersion !== expectedLifecycle.lifecycleVersion ||
      session.lifecycleState !== "active" ||
      session.status === "archived")
  )
    return false;
  const machineId = state.machineId;
  if (process.env.ENTRY_HOSTING_BOXD_MACHINE_ID?.trim() === machineId)
    throw new VerifiedDeleteDisabledError();
  // Keep the existing verified-cleanup prefix so all current admission gates
  // continue to recognize it. A dispatch marker is never eligible for expiry.
  const pendingDelete = session.lifecycleRunId?.startsWith(
    "verified-cleanup:delete:",
  )
    ? session.lifecycleRunId
    : null;
  // Only the stronger admission settlement mode has the extra owner,
  // alias, reservation and generation fences needed to bypass the destructive
  // canary. Existing callers retain the original exact canary requirement.
  if (!options?.settleOnly && !isVerifiedDeleteEnabled(process.env, machineId))
    throw new VerifiedDeleteDisabledError();
  if (
    options?.settleOnly &&
    (session.userId !== options.settleOnly.userId ||
      state.machineName !== options.settleOnly.machineName ||
      !process.env.ENTRY_HOSTING_BOXD_MACHINE_ID?.trim() ||
      !pendingDelete ||
      pendingDelete !== options.settleOnly.marker ||
      !decodeVerifiedDeleteReceipt(pendingDelete))
  )
    return false;
  let claim =
    pendingDelete ??
    "verified-cleanup:" + Date.now() + ":" + crypto.randomUUID();
  let dispatched = Boolean(pendingDelete);
  const machineReference = and(
    sql`${sessions.sandboxState}->>'type' = 'boxd'`,
    sql`${sessions.sandboxState}->>'machineId' = ${machineId}`,
  );
  const whereMachine = and(
    eq(sessions.userId, session.userId),
    machineReference,
  );
  // Only fields actually used for claim/fence checks. Cached Git diffs and
  // unrelated session/chat payloads can be many megabytes and must not read.
  const cleanupFields = {
    id: sessions.id,
    status: sessions.status,
    projectId: sessions.projectId,
    sandboxState: sessions.sandboxState,
    lifecycleVersion: sessions.lifecycleVersion,
    lifecycleRunId: sessions.lifecycleRunId,
    lifecycleState: sessions.lifecycleState,
    activeSandboxCommand: sessions.activeSandboxCommand,
    sandboxProvisioningRunId: sessions.sandboxProvisioningRunId,
    lastActivityAt: sessions.lastActivityAt,
    snapshotUrl: sessions.snapshotUrl,
    snapshotSizeBytes: sessions.snapshotSizeBytes,
    snapshotCreatedAt: sessions.snapshotCreatedAt,
  };
  const chatFields = {
    activeStreamId: chats.activeStreamId,
    status: chats.status,
  };
  type CleanupRow = Pick<
    typeof sessions.$inferSelect,
    keyof typeof cleanupFields
  >;
  // A row lock on a set of sessions does not lock the predicate against
  // new rows. Every write must therefore target only the checked members,
  // and a partial write must abort the enclosing transaction.
  const requireExactUpdatedMembers = (
    updated: readonly { id: string }[],
    expected: readonly { id: string }[],
  ) => {
    const ids = new Set(updated.map((row) => row.id));
    if (
      updated.length !== expected.length ||
      ids.size !== expected.length ||
      expected.some((row) => !ids.has(row.id))
    )
      throw new Error(
        "Workspace cleanup write membership changed; retaining state",
      );
  };
  // A globally shared Boxd credential can address this physical machine.
  // Never treat a known cross-owner reference as exclusive workspace
  // ownership. Return only a bounded boolean, not any other user's row.
  // This is an observed-conflict defense, not a global writer fence: another
  // uninstrumented writer can publish a new reference after the transaction.
  // The isolated machine canary remains the only enabled deletion mode.
  const hasOtherOwnerReference = async (
    tx: Parameters<Parameters<DrizzleClient["transaction"]>[0]>[0],
  ): Promise<boolean> => {
    const [conflict] = await tx
      .select({ conflict: sql<boolean>`true` })
      .from(sessions)
      .where(and(ne(sessions.userId, session.userId), machineReference))
      .limit(1);
    return Boolean(conflict?.conflict);
  };
  // The admission retry holds the owner lock before the existing group lock,
  // matching fresh admission's ordering. The read-only settlement must not
  // clear a handle with an unbound alias or pending reservation.
  const sharedTerminalGuard = isSharedTerminal
    ? await import("./shared-terminal-lifecycle")
    : undefined;
  const scope = { sessionId, userId: session.userId, machineId };
  const lockSettlementOwner = async (
    tx: Parameters<Parameters<DrizzleClient["transaction"]>[0]>[0],
    requireSharedPlan = true,
  ) => {
    if (sharedTerminalGuard && requireSharedPlan)
      return (
        (await sharedTerminalGuard.lockSharedTerminalCleanupOwner(
          tx,
          scope,
        )) === "shared"
      );
    if (!options?.settleOnly && !sharedTerminalGuard) return true;
    const [owner] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, session.userId))
      .for("update");
    return Boolean(owner);
  };
  const hasSettlementConflict = async (
    tx: Parameters<Parameters<DrizzleClient["transaction"]>[0]>[0],
    group: readonly CleanupRow[],
  ) => {
    if (!options?.settleOnly) return false;
    if (
      !state.machineName ||
      group.length !== options.settleOnly.group.length ||
      group.some((row) => {
        const current = row.sandboxState;
        return (
          current?.type !== "boxd" ||
          current.machineName !== options.settleOnly?.machineName ||
          ("sandboxId" in current &&
            current.sandboxId &&
            current.sandboxId !== machineId) ||
          !options.settleOnly?.group.some(
            (expected) =>
              expected.id === row.id &&
              expected.lifecycleVersion === row.lifecycleVersion,
          )
        );
      })
    )
      return true;
    const [alias] = await tx
      .select({ conflict: sql<boolean>`true` })
      .from(sessions)
      .where(
        and(
          sql`${sessions.sandboxState}->>'type' = 'boxd'`,
          or(
            sql`${sessions.sandboxState}->>'sandboxId' = ${machineId}`,
            sql`${sessions.sandboxState}->>'machineName' = ${state.machineName}`,
          ),
          or(
            ne(sessions.userId, session.userId),
            sql`${sessions.sandboxState}->>'machineId' IS DISTINCT FROM ${machineId}`,
          ),
        ),
      )
      .limit(1);
    if (alias) return true;
    const [admission] = await tx
      .select({ id: sandboxAdmissions.id })
      .from(sandboxAdmissions)
      .where(
        inArray(
          sandboxAdmissions.sessionId,
          group.map((row) => row.id),
        ),
      )
      .limit(1);
    return Boolean(admission);
  };
  const hasSharedTerminalConflict = async (
    tx: Parameters<Parameters<DrizzleClient["transaction"]>[0]>[0],
    group: readonly CleanupRow[],
  ) => {
    if (!sharedTerminalGuard) return false;
    if (!state.machineName || !expectedLifecycle?.sharedTerminalActivity)
      return true;
    return sharedTerminalGuard.hasSharedTerminalCleanupConflict(
      tx,
      scope,
      state.machineName,
      group.map((row) => row.id),
      expectedLifecycle.sharedTerminalActivity,
    );
  };
  const activeStatuses = ["queued", "running", "sleeping", "resuming"] as const;
  const acquire = await db.transaction(async (tx) => {
    if (!(await lockSettlementOwner(tx))) return null;
    const group = await tx
      .select(cleanupFields)
      .from(sessions)
      .where(whereMachine)
      .orderBy(sessions.id)
      .for("update");
    const target = group.find((s) => s.id === sessionId);
    if (
      !target ||
      target.lifecycleVersion !== session.lifecycleVersion ||
      (expectedLifecycle &&
        (target.lifecycleRunId !== expectedLifecycle.runId ||
          target.lifecycleVersion !== expectedLifecycle.lifecycleVersion ||
          target.lifecycleState !== "active" ||
          target.status === "archived")) ||
      (options?.requireArchived && target.status !== "archived")
    )
      return null;
    if (await hasOtherOwnerReference(tx)) return null;
    if (await hasSettlementConflict(tx, group)) return null;
    if (await hasSharedTerminalConflict(tx, group)) return null;
    if (
      pendingDelete &&
      group.some(
        (s) =>
          s.lifecycleRunId !== pendingDelete ||
          s.lifecycleState !== "hibernating",
      )
    )
      return null;
    if (
      hasActiveWorkspaceWriter(group) ||
      group.some(
        (s) =>
          s.lifecycleState === "migrating" ||
          s.lifecycleState === "provisioning" ||
          s.lifecycleState === "restoring" ||
          (!pendingDelete &&
            (s.lifecycleRunId?.startsWith("verified-cleanup:delete:") ||
              (s.lifecycleState === "hibernating" &&
                (!s.lifecycleRunId?.startsWith("verified-cleanup:") ||
                  !Number.isFinite(Number(s.lifecycleRunId.split(":")[1])) ||
                  Date.now() - Number(s.lifecycleRunId.split(":")[1]) <
                    30 * 60_000)))),
      )
    )
      return null;
    const groupChats = await tx
      .select(chatFields)
      .from(chats)
      .where(
        inArray(
          chats.sessionId,
          group.map((s) => s.id),
        ),
      );
    if (
      groupChats.some(
        (c) =>
          c.activeStreamId ||
          activeStatuses.some((status) => c.status === status),
      )
    )
      return null;
    if (pendingDelete) return group;
    const claimed = await tx
      .update(sessions)
      .set({
        lifecycleState: "hibernating",
        lifecycleRunId: claim,
        lifecycleError: null,
      })
      .where(
        and(
          whereMachine,
          inArray(
            sessions.id,
            group.map((row) => row.id),
          ),
        ),
      )
      .returning({ id: sessions.id });
    requireExactUpdatedMembers(claimed, group);
    return group;
  });
  if (!acquire) return false;
  let expectedArchive = pendingDelete
    ? {
        snapshotUrl: session.snapshotUrl,
        bytes: session.snapshotSizeBytes,
        createdAt: session.snapshotCreatedAt,
      }
    : null;
  let preparation:
    | Awaited<ReturnType<typeof prepareVerifiedExistingBoxdDeletion>>
    | undefined;
  const verifyClaim = async (
    snapshot?: { snapshotUrl: string; bytes: number },
    finish = false,
  ) => {
    const committed = await db.transaction(async (tx) => {
      if (!(await lockSettlementOwner(tx, Boolean(snapshot))))
        throw new Error("Workspace cleanup owner changed; retaining state");
      const group = await tx
        .select(cleanupFields)
        .from(sessions)
        .where(whereMachine)
        .orderBy(sessions.id)
        .for("update");
      if (
        group.length !== acquire.length ||
        (options?.requireArchived &&
          group.find((s) => s.id === sessionId)?.status !== "archived") ||
        group.some((s) => {
          const previous = acquire.find((old) => old.id === s.id);
          return (
            !previous ||
            s.lifecycleVersion !== previous.lifecycleVersion ||
            s.status !== previous.status ||
            s.projectId !== previous.projectId ||
            JSON.stringify(s.sandboxState) !==
              JSON.stringify(previous.sandboxState) ||
            s.lifecycleRunId !== claim ||
            s.lifecycleState !== "hibernating" ||
            s.activeSandboxCommand ||
            s.sandboxProvisioningRunId ||
            (expectedArchive !== null &&
              (s.snapshotUrl !== expectedArchive.snapshotUrl ||
                s.snapshotSizeBytes !== expectedArchive.bytes ||
                s.snapshotCreatedAt?.getTime() !==
                  expectedArchive.createdAt?.getTime())) ||
            s.lastActivityAt?.getTime() !== previous.lastActivityAt?.getTime()
          );
        })
      )
        throw new Error("Workspace cleanup claim changed; retaining state");
      if (await hasOtherOwnerReference(tx))
        throw new Error("Workspace cleanup ownership changed; retaining state");
      if (await hasSettlementConflict(tx, group))
        throw new Error(
          "Workspace cleanup alias or admission changed; retaining state",
        );
      const groupChats = await tx
        .select(chatFields)
        .from(chats)
        .where(
          inArray(
            chats.sessionId,
            group.map((s) => s.id),
          ),
        );
      if (
        groupChats.some(
          (c) =>
            c.activeStreamId ||
            activeStatuses.some((status) => c.status === status),
        )
      )
        throw new Error("Workspace became active; retaining state");
      if (snapshot) {
        if (await hasSharedTerminalConflict(tx, group))
          throw new Error(
            "Shared terminal cleanup activity or consumers changed; retaining state",
          );
        if (!preparation)
          throw new Error("Provider deletion scope was not captured");
        const createdAt = new Date();
        const dispatchClaim = encodeVerifiedDeleteReceipt(
          preparation.scope,
          snapshot,
          createdAt.getTime(),
        );
        const saved = await tx
          .update(sessions)
          .set({
            snapshotUrl: snapshot.snapshotUrl,
            snapshotSizeBytes: snapshot.bytes,
            snapshotCreatedAt: createdAt,
            lifecycleRunId: dispatchClaim,
          })
          .where(
            and(
              whereMachine,
              eq(sessions.lifecycleRunId, claim),
              inArray(
                sessions.id,
                group.map((row) => row.id),
              ),
            ),
          )
          .returning({ id: sessions.id });
        requireExactUpdatedMembers(saved, group);
        return { dispatchClaim, createdAt, snapshot };
      }
      if (finish)
        for (const row of group) {
          const settled = await tx
            .update(sessions)
            .set({
              sandboxState: clearSandboxResumeState(row.sandboxState),
              lifecycleRunId: null,
              lifecycleState:
                row.status === "archived" ? "archived" : "hibernated",
              lifecycleError: null,
              sandboxExpiresAt: null,
              hibernateAfter: null,
            })
            .where(
              and(
                whereMachine,
                eq(sessions.id, row.id),
                eq(sessions.lifecycleRunId, claim),
              ),
            )
            .returning({ id: sessions.id });
          requireExactUpdatedMembers(settled, [row]);
        }
    });
    // Do not call the provider until the transaction acknowledgement arrives.
    // If acknowledgement is lost after commit, the old-claim catch cannot clear
    // the new marker; later reconciliation still uses read-only inspection.
    if (committed) {
      claim = committed.dispatchClaim;
      dispatched = true;
      expectedArchive = {
        snapshotUrl: committed.snapshot.snapshotUrl,
        bytes: committed.snapshot.bytes,
        createdAt: committed.createdAt,
      };
    }
  };
  try {
    if (pendingDelete) {
      if (
        !expectedArchive?.snapshotUrl ||
        !expectedArchive.bytes ||
        !expectedArchive.createdAt ||
        acquire.some(
          (s) =>
            s.snapshotUrl !== expectedArchive!.snapshotUrl ||
            s.snapshotSizeBytes !== expectedArchive!.bytes ||
            s.snapshotCreatedAt?.getTime() !==
              expectedArchive!.createdAt!.getTime() ||
            (s.lastActivityAt?.getTime() ?? 0) >
              expectedArchive!.createdAt!.getTime(),
        )
      )
        return false;
      // Legacy/unbound markers never settle on a generic 404. Keep a
      // read-only diagnostic for them; no additional archive traffic.
      if (!decodeVerifiedDeleteReceipt(pendingDelete)) {
        await inspectExistingBoxdMachine(machineId);
        return false;
      }
      if (
        !matchesVerifiedDeleteArchive(
          pendingDelete,
          {
            snapshotUrl: expectedArchive.snapshotUrl,
            bytes: expectedArchive.bytes,
          },
          expectedArchive.createdAt,
        )
      )
        return false;
      // Only an exact authenticated positive history record PLUS absence can
      // enable a full archive readback. Failures retain the marker and handle.
      if (
        !(await confirmVerifiedExistingBoxdDeletion(pendingDelete, machineId))
      )
        return false;
      if (
        !(await verifyPreviousMachineArchive({
          snapshotUrl: expectedArchive.snapshotUrl,
          bytes: expectedArchive.bytes,
          userId: session.userId,
          machineId,
        }))
      )
        return false;
      await verifyClaim(undefined, true);
      return true;
    }
    await runVerifiedCleanup<Sandbox>({
      connectExisting: async () => {
        try {
          return await connectSandbox({
            state,
            options: { lightweight: true, createIfMissing: false },
          });
        } catch (error) {
          if (
            !(error instanceof Error) ||
            error.name !== "BoxdMachineNotFoundError"
          )
            throw error;
          return null;
        }
      },
      archive: (sandbox) =>
        saveVerifiedSandboxWorkspaceToR2({
          sandbox,
          userId: session.userId,
          sessionId,
          projectId: session.projectId,
          machineId,
        }),
      persistVerified: async (backup) => {
        preparation = await prepareVerifiedExistingBoxdDeletion(machineId);
        await verifyClaim(backup);
      },
      // Missing under current credentials can be a masked 404. A previously
      // verified archive is not proof that the current provider scope matches.
      verifyPrevious: async () => false,
      deleteAndConfirm: async () => {
        if (!preparation)
          throw new Error("Provider deletion scope was not captured");
        await preparation.deleteAndConfirm();
      },
      finish: () => verifyClaim(undefined, true),
    });
    return true;
  } catch (error) {
    // Settlement performs no mutation prior to its final fenced commit.
    // On a failed proof or changed generation, leave the new owner/state
    // untouched, rather than updating it with a stale lifecycle error.
    if (pendingDelete) throw error;
    // Before dispatch, the machine remains available for a fresh backup.
    // After dispatch, even timeout is an unknown outcome: never reopen the
    // workspace or replay DELETE. Stable authenticated scope is needed to reconcile it.
    try {
      await db.transaction(async (tx) => {
        const failed = await tx
          .update(sessions)
          .set({
            lifecycleState: dispatched ? "hibernating" : "failed",
            lifecycleRunId: dispatched ? claim : null,
            lifecycleError: dispatched
              ? "Workspace deletion unconfirmed; verified archive and machine handle retained."
              : error instanceof Error &&
                  error.name === "VerifiedBackupSizeLimit"
                ? error.message
                : error instanceof Error &&
                    error.name === "VerifiedBackupOutcomeUnknownError"
                  ? "Workspace backup outcome unconfirmed; machine and existing snapshot retained. No terminal upload failure was established."
                  : "Verified workspace cleanup failed; machine handle retained. Retry after checking R2 availability and workspace status.",
          })
          .where(
            and(
              whereMachine,
              eq(sessions.lifecycleRunId, claim),
              inArray(
                sessions.id,
                acquire.map((row) => row.id),
              ),
            ),
          )
          .returning({ id: sessions.id });
        requireExactUpdatedMembers(failed, acquire);
      });
    } catch {
      // A new marker, missing member or ambiguous acknowledgement must not
      // let an error handler partially reopen the originally claimed group.
      // Preserve the original failure and leave any newer state untouched.
    }
    throw error;
  }
}
