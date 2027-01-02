import "server-only";
import { hasPersonalWorkspaceMarker } from "@entry-agents/sandbox/state.js";
import { and, eq, inArray, sql } from "drizzle-orm";
import { connectSandbox } from "@entry-agents/sandbox";
import { db } from "@/lib/db/client";
import { sessions } from "@/lib/db/schema";
import { getSessionById } from "@/lib/db/sessions";
import {
  canPublishWorkspaceCheckpoint,
  isCheckpointableLifecycle,
  isUnambiguousCheckpointGroup,
} from "./workspace-autosave-core";
import { saveVerifiedSandboxWorkspaceToR2 } from "./r2-sandbox-io";

// Both locked reads must use the same CAS fields. Large cached Git diffs do
// not participate in checkpoint publication or sandbox connection.
const checkpointSessionFields = {
  id: sessions.id,
  userId: sessions.userId,
  status: sessions.status,
  projectId: sessions.projectId,
  repoOwner: sessions.repoOwner,
  repoName: sessions.repoName,
  sandboxState: sessions.sandboxState,
  snapshotUrl: sessions.snapshotUrl,
  snapshotCreatedAt: sessions.snapshotCreatedAt,
  snapshotSizeBytes: sessions.snapshotSizeBytes,
  lifecycleVersion: sessions.lifecycleVersion,
  lifecycleRunId: sessions.lifecycleRunId,
  lifecycleState: sessions.lifecycleState,
  lastActivityAt: sessions.lastActivityAt,
  sandboxProvisioningRunId: sessions.sandboxProvisioningRunId,
  activeSandboxCommand: sessions.activeSandboxCommand,
};

class CheckpointPublicationMismatchError extends Error {
  constructor() {
    super("Checkpoint publication did not update every checked member");
    this.name = "CheckpointPublicationMismatchError";
  }
}

/** A non-destructive checkpoint. A shared-machine CAS prevents an old checkpoint
 * replacing a newer pointer / different VM. It never authorizes deletion. */
export async function checkpointBoxdWorkspace(
  sessionId: string,
): Promise<"saved" | "busy" | "unavailable"> {
  const current = await getSessionById(sessionId, { omitCachedDiff: true });
  const state = current?.sandboxState;
  if (
    !current ||
    hasPersonalWorkspaceMarker(state) ||
    state?.type !== "boxd" ||
    !("machineId" in state) ||
    !state.machineId
  )
    return "unavailable";
  // A delayed save may run after the workspace has stopped. A terminal
  // inactive lifecycle is not evidence of a missing backup or a new demand.
  if (
    ["hibernated", "failed", "archived"].includes(current.lifecycleState ?? "")
  )
    return "unavailable";
  const scope = and(
    eq(sessions.userId, current.userId),
    sql`${sessions.sandboxState}->>'type' = 'boxd'`,
    sql`${sessions.sandboxState}->>'machineId' = ${state.machineId}`,
  );
  const marker = "autosave:" + crypto.randomUUID();
  const started = new Date();
  const group = await db.transaction(async (tx) => {
    const rows = await tx
      .select(checkpointSessionFields)
      .from(sessions)
      .where(scope)
      .orderBy(sessions.id)
      .for("update");
    if (
      !isUnambiguousCheckpointGroup(rows, sessionId) ||
      !rows.some(
        (s) =>
          s.id === sessionId &&
          s.status !== "archived" &&
          isCheckpointableLifecycle(s.lifecycleState),
      ) ||
      rows.some(
        (s) =>
          s.sandboxProvisioningRunId ||
          s.lifecycleRunId?.startsWith("verified-cleanup:") ||
          ["hibernating", "migrating", "provisioning", "restoring"].includes(
            s.lifecycleState ?? "",
          ) ||
          (s.activeSandboxCommand &&
            (!s.activeSandboxCommand.cmdId.startsWith("autosave:") ||
              started.getTime() - s.activeSandboxCommand.startedAt <
                15 * 60_000)),
      )
    )
      return null;
    for (const row of rows) {
      if (row.activeSandboxCommand?.cmdId.startsWith("autosave:"))
        await tx
          .update(sessions)
          .set({ activeSandboxCommand: null })
          .where(eq(sessions.id, row.id));
    }
    await tx
      .update(sessions)
      .set({
        activeSandboxCommand: {
          cmdId: marker,
          command: "workspace checkpoint",
          cwd: "",
          startedAt: started.getTime(),
        },
      })
      .where(and(scope, eq(sessions.id, sessionId)));
    return rows;
  });
  if (!group) return "busy";
  try {
    // The pre-lock lookup identifies the machine group only. The locked
    // row is authoritative for the archive namespace and connection state.
    const before = group.find((s) => s.id === sessionId)!;
    const lockedState = before.sandboxState;
    if (
      lockedState?.type !== "boxd" ||
      !("machineId" in lockedState) ||
      lockedState.machineId !== state.machineId
    )
      return "busy";
    const sandbox = await connectSandbox({
      state: lockedState,
      options: { createIfMissing: false, resume: false, lightweight: true },
    });
    const backup = await saveVerifiedSandboxWorkspaceToR2({
      sandbox,
      userId: before.userId,
      sessionId,
      projectId: before.projectId,
      machineId: state.machineId,
      purpose: "checkpoint",
      ...(before.snapshotUrl && before.snapshotSizeBytes
        ? {
            previous: {
              snapshotUrl: before.snapshotUrl,
              bytes: before.snapshotSizeBytes,
            },
          }
        : {}),
    });
    return await db.transaction(async (tx) => {
      const rows = await tx
        .select(checkpointSessionFields)
        .from(sessions)
        .where(scope)
        .orderBy(sessions.id)
        .for("update");
      if (
        !isUnambiguousCheckpointGroup(rows, sessionId) ||
        !canPublishWorkspaceCheckpoint(group, rows, sessionId, marker)
      )
        return "busy" as const;
      // READ COMMITTED does not lock a predicate against new matching
      // members. Publish solely to the exact rows validated and locked
      // above, including archived siblings of the same workspace.
      const checkedIds = new Set(rows.map((row) => row.id));
      const published = await tx
        .update(sessions)
        .set({
          snapshotUrl: backup.snapshotUrl,
          snapshotCreatedAt: started,
          snapshotSizeBytes: backup.bytes,
        })
        .where(and(scope, inArray(sessions.id, [...checkedIds])))
        .returning({ id: sessions.id });
      if (
        published.length !== checkedIds.size ||
        published.some((row) => !checkedIds.has(row.id))
      )
        throw new CheckpointPublicationMismatchError();
      return "saved" as const;
    });
  } catch (error) {
    // Returning "busy" inside a partially applied transaction would commit
    // some pointers. Throw to roll back all of them first.
    if (error instanceof CheckpointPublicationMismatchError) return "busy";
    throw error;
  } finally {
    await db
      .update(sessions)
      .set({ activeSandboxCommand: null })
      .where(
        and(
          scope,
          eq(sessions.id, sessionId),
          sql`${sessions.activeSandboxCommand}->>'cmdId' = ${marker}`,
        ),
      );
  }
}
