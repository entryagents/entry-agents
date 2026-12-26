import "server-only";
import { and, eq, sql } from "drizzle-orm";
import { connectSandbox } from "@entry-agents/sandbox";
import { db } from "@/lib/db/client";
import { sessions } from "@/lib/db/schema";
import { getSessionById } from "@/lib/db/sessions";
import {
  canPublishWorkspaceCheckpoint,
  isUnambiguousCheckpointGroup,
} from "./workspace-autosave-core";
import { saveVerifiedSandboxWorkspaceToR2 } from "./r2-sandbox-io";

/** A non-destructive checkpoint. A shared-machine CAS prevents an old checkpoint
 * replacing a newer pointer / different VM. It never authorizes deletion. */
export async function checkpointBoxdWorkspace(
  sessionId: string,
): Promise<"saved" | "busy" | "unavailable"> {
  const current = await getSessionById(sessionId);
  const state = current?.sandboxState;
  if (
    !current ||
    state?.type !== "boxd" ||
    !("machineId" in state) ||
    !state.machineId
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
      .select()
      .from(sessions)
      .where(scope)
      .orderBy(sessions.id)
      .for("update");
    if (
      !isUnambiguousCheckpointGroup(rows, sessionId) ||
      !rows.some((s) => s.id === sessionId && s.status !== "archived") ||
      rows.some(
        (s) =>
          s.sandboxProvisioningRunId ||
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
    const sandbox = await connectSandbox({
      state,
      options: { createIfMissing: false, lightweight: true },
    });
    const before = group.find((s) => s.id === sessionId)!;
    const backup = await saveVerifiedSandboxWorkspaceToR2({
      sandbox,
      userId: current.userId,
      sessionId,
      projectId: current.projectId,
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
        .select()
        .from(sessions)
        .where(scope)
        .orderBy(sessions.id)
        .for("update");
      if (
        !isUnambiguousCheckpointGroup(rows, sessionId) ||
        !canPublishWorkspaceCheckpoint(group, rows, sessionId, marker)
      )
        return "busy" as const;
      await tx
        .update(sessions)
        .set({
          snapshotUrl: backup.snapshotUrl,
          snapshotCreatedAt: started,
          snapshotSizeBytes: backup.bytes,
        })
        .where(scope);
      return "saved" as const;
    });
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
