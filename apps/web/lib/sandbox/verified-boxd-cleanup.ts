import "server-only";
import { connectSandbox, type Sandbox } from "@entry-agents/sandbox";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import type { DrizzleClient } from "@/lib/db/client-impl";
import { chats, sessions } from "@/lib/db/schema";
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
} from "./verified-cleanup-core";

/** Expected operator safety refusal before a cleanup claim or provider call. */
export class VerifiedDeleteDisabledError extends Error {
  constructor() {
    super(
      "Verified VM deletion is disabled for this machine. Machine retained until all workspace writers can be quiesced.",
    );
    this.name = "VerifiedDeleteDisabledError";
  }
}

/** Durable cleanup claim shared by all sessions referencing the same physical VM. */
export async function cleanupBoxdWorkspace(
  sessionId: string,
  options?: {
    requireArchived?: boolean;
    /** Bind an external cleanup request to the machine it actually selected. */
    expectedMachineId?: string;
  },
): Promise<boolean> {
  const session = await getSessionById(sessionId);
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
  if (!isVerifiedDeleteEnabled(process.env, state.machineId)) {
    throw new VerifiedDeleteDisabledError();
  }
  const machineId = state.machineId;
  const claim = "verified-cleanup:" + Date.now() + ":" + crypto.randomUUID();
  const machineReference = and(
    sql`${sessions.sandboxState}->>'type' = 'boxd'`,
    sql`${sessions.sandboxState}->>'machineId' = ${machineId}`,
  );
  const whereMachine = and(
    eq(sessions.userId, session.userId),
    machineReference,
  );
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
  const activeStatuses = ["queued", "running", "sleeping", "resuming"] as const;
  const acquire = await db.transaction(async (tx) => {
    const group = await tx
      .select()
      .from(sessions)
      .where(whereMachine)
      .orderBy(sessions.id)
      .for("update");
    const target = group.find((s) => s.id === sessionId);
    if (!target || (options?.requireArchived && target.status !== "archived"))
      return null;
    if (await hasOtherOwnerReference(tx)) return null;
    if (
      hasActiveWorkspaceWriter(group) ||
      group.some(
        (s) =>
          s.lifecycleState === "migrating" ||
          s.lifecycleState === "provisioning" ||
          s.lifecycleState === "restoring" ||
          (s.lifecycleState === "hibernating" &&
            (!s.lifecycleRunId?.startsWith("verified-cleanup:") ||
              Date.now() - Number(s.lifecycleRunId.split(":")[1]) <
                30 * 60_000)),
      )
    )
      return null;
    const groupChats = await tx
      .select()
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
    await tx
      .update(sessions)
      .set({
        lifecycleState: "hibernating",
        lifecycleRunId: claim,
        lifecycleError: null,
      })
      .where(whereMachine);
    return group;
  });
  if (!acquire) return false;
  const verifyClaim = async (
    snapshot?: { snapshotUrl: string; bytes: number },
    finish = false,
  ) => {
    await db.transaction(async (tx) => {
      const group = await tx
        .select()
        .from(sessions)
        .where(whereMachine)
        .orderBy(sessions.id)
        .for("update");
      if (
        group.length !== acquire.length ||
        (options?.requireArchived &&
          group.find((s) => s.id === sessionId)?.status !== "archived") ||
        group.some(
          (s) =>
            s.lifecycleRunId !== claim ||
            s.lifecycleState !== "hibernating" ||
            s.activeSandboxCommand ||
            s.sandboxProvisioningRunId ||
            s.lastActivityAt?.getTime() !==
              acquire.find((old) => old.id === s.id)?.lastActivityAt?.getTime(),
        )
      )
        throw new Error("Workspace cleanup claim changed; retaining state");
      if (await hasOtherOwnerReference(tx))
        throw new Error("Workspace cleanup ownership changed; retaining state");
      const groupChats = await tx
        .select()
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
      if (snapshot)
        await tx
          .update(sessions)
          .set({
            snapshotUrl: snapshot.snapshotUrl,
            snapshotSizeBytes: snapshot.bytes,
            snapshotCreatedAt: new Date(),
          })
          .where(whereMachine);
      if (finish)
        for (const row of group) {
          await tx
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
              and(eq(sessions.id, row.id), eq(sessions.lifecycleRunId, claim)),
            );
        }
    });
  };
  try {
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
      persistVerified: (backup) => verifyClaim(backup),
      verifyPrevious: async () => {
        if (
          !session.snapshotCreatedAt ||
          acquire.some(
            (s) =>
              (s.lastActivityAt?.getTime() ?? 0) >
              session.snapshotCreatedAt!.getTime(),
          )
        )
          return false;
        return await verifyPreviousMachineArchive({
          snapshotUrl: session.snapshotUrl,
          bytes: session.snapshotSizeBytes,
          userId: session.userId,
          machineId,
        });
      },
      deleteAndConfirm: async (sandbox) => {
        if (!sandbox.destroy)
          throw new Error("Provider cannot confirm deletion");
        await sandbox.destroy();
      },
      finish: () => verifyClaim(undefined, true),
    });
    return true;
  } catch (error) {
    // Keep the handle and any already committed verified archive for retry.
    await db
      .update(sessions)
      .set({
        lifecycleState: "failed",
        lifecycleRunId: null,
        lifecycleError:
          error instanceof Error && error.name === "VerifiedBackupSizeLimit"
            ? error.message
            : "Verified workspace cleanup failed; machine handle retained. Retry after checking R2 availability and workspace status.",
      })
      .where(and(whereMachine, eq(sessions.lifecycleRunId, claim)));
    throw error;
  }
}
