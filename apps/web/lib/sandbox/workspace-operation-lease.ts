import "server-only";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { chats, sessions } from "@/lib/db/schema";
import type { SessionRecord } from "@/lib/db/sessions";

export class WorkspaceOperationBusyError extends Error {
  constructor() {
    super("Workspace is busy or backing up; retry shortly.");
    this.name = "WorkspaceOperationBusyError";
  }
}

/** Atomically admit a direct workspace operation against the same machine
 * group and row lock used by verified cleanup. Retain a durable marker until
 * the operation settles; do not time-expire a potentially active writer.
 */
export async function acquireWorkspaceOperation(
  session: SessionRecord,
  label: string,
): Promise<() => Promise<void>> {
  const state = session.sandboxState;
  if (state?.type !== "boxd" || !("machineId" in state) || !state.machineId)
    return async () => {};
  const marker = "manual-op:" + crypto.randomUUID();
  const scope = and(
    eq(sessions.userId, session.userId),
    sql`${sessions.sandboxState}->>'type' = 'boxd'`,
    sql`${sessions.sandboxState}->>'machineId' = ${state.machineId}`,
  );
  await db.transaction(async (tx) => {
    const group = await tx
      .select()
      .from(sessions)
      .where(scope)
      .orderBy(sessions.id)
      .for("update");
    if (
      !group.some((s) => s.id === session.id && s.status !== "archived") ||
      group.some(
        (s) =>
          s.lifecycleState === "hibernating" ||
          s.lifecycleRunId?.startsWith("verified-cleanup:") ||
          s.activeSandboxCommand,
      )
    )
      throw new WorkspaceOperationBusyError();
    const active = await tx
      .select()
      .from(chats)
      .where(
        inArray(
          chats.sessionId,
          group.map((s) => s.id),
        ),
      );
    if (
      active.some(
        (c) =>
          c.activeStreamId ||
          ["queued", "running", "sleeping", "resuming"].includes(c.status),
      )
    )
      throw new WorkspaceOperationBusyError();
    await tx
      .update(sessions)
      .set({
        activeSandboxCommand: {
          cmdId: marker,
          command: label,
          cwd: "",
          startedAt: Date.now(),
        },
        lastActivityAt: new Date(),
      })
      .where(and(eq(sessions.id, session.id), scope));
  });
  return async () => {
    const released = await db
      .update(sessions)
      .set({ activeSandboxCommand: null, lastActivityAt: new Date() })
      .where(
        and(
          eq(sessions.id, session.id),
          scope,
          sql`${sessions.activeSandboxCommand}->>'cmdId' = ${marker}`,
        ),
      )
      .returning({ id: sessions.id });
    if (released.length && label !== "dev-server") {
      const { queueWorkspaceCheckpoint } =
        await import("./workspace-autosave-kick");
      await queueWorkspaceCheckpoint(session.id);
    }
  };
}
