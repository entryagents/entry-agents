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
  session: Pick<SessionRecord, "id" | "userId" | "sandboxState">,
  label: string,
  terminalRequestId?: string,
): Promise<() => Promise<void>> {
  const state = session.sandboxState;
  if (state?.type !== "boxd" || !("machineId" in state) || !state.machineId)
    return async () => {};
  const marker = terminalRequestId
    ? terminalOperationMarker(terminalRequestId)
    : "manual-op:" + crypto.randomUUID();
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

export function terminalOperationMarker(requestId: string): string {
  return "manual-op:terminal:" + requestId;
}
export function isTerminalRequestId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  );
}
export async function attachTerminalProviderCommand(
  sessionId: string,
  requestId: string,
  remoteCmdId: string,
): Promise<boolean> {
  // Preserve cancellation flag if a stop request won the race before provider dispatch.
  const [row] = await db
    .update(sessions)
    .set({
      activeSandboxCommand: sql`jsonb_set(${sessions.activeSandboxCommand}, '{remoteCmdId}', to_jsonb(${remoteCmdId}::text), true)`,
    })
    .where(
      and(
        eq(sessions.id, sessionId),
        sql`${sessions.activeSandboxCommand}->>'cmdId' = ${terminalOperationMarker(requestId)}`,
      ),
    )
    .returning({ active: sessions.activeSandboxCommand });
  return !row || row.active?.cancellationRequested === true;
}
export async function requestTerminalCancellation(
  sessionId: string,
  requestId: string,
) {
  const [row] = await db
    .update(sessions)
    .set({
      activeSandboxCommand: sql`jsonb_set(${sessions.activeSandboxCommand}, '{cancellationRequested}', 'true'::jsonb, true)`,
    })
    .where(
      and(
        eq(sessions.id, sessionId),
        sql`${sessions.activeSandboxCommand}->>'cmdId' = ${terminalOperationMarker(requestId)}`,
      ),
    )
    .returning({
      active: sessions.activeSandboxCommand,
      state: sessions.sandboxState,
    });
  return row;
}
