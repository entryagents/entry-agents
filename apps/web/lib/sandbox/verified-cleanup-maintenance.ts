import "server-only";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { sessions } from "@/lib/db/schema";
import { decodeVerifiedDeleteReceipt } from "@entry-agents/sandbox";
import {
  selectAdmissionReceiptCandidates,
  type ScheduledReceiptSettlement,
} from "./admission-receipt-settlement";
import { cleanupBoxdWorkspace } from "./verified-boxd-cleanup";

/** Workflow step only; lock/fence and authenticated provider + archive proof
 * are in cleanupBoxdWorkspace. No generic cleanup or fresh DELETE fallback. */
export async function settleScheduledReceipt(
  scheduled: ScheduledReceiptSettlement,
): Promise<boolean> {
  const rows = await db
    .select({
      id: sessions.id,
      sandboxState: sessions.sandboxState,
      lifecycleVersion: sessions.lifecycleVersion,
      lifecycleRunId: sessions.lifecycleRunId,
      lifecycleState: sessions.lifecycleState,
      activeSandboxCommand: sessions.activeSandboxCommand,
      sandboxProvisioningRunId: sessions.sandboxProvisioningRunId,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.userId, scheduled.userId),
        sql`${sessions.sandboxState}->>'type' = 'boxd'`,
        sql`${sessions.sandboxState}->>'machineId' = ${scheduled.machineId}`,
      ),
    );
  if (
    !rows.some(
      (row) =>
        row.id === scheduled.sessionId &&
        row.lifecycleVersion === scheduled.lifecycleVersion &&
        row.lifecycleRunId === scheduled.marker,
    )
  )
    return false;
  const [candidate] = selectAdmissionReceiptCandidates({
    rows,
    requestId: scheduled.marker,
    requestSessionId: "",
    admissionSessionIds: new Set(),
    protectedMachineId: process.env.ENTRY_HOSTING_BOXD_MACHINE_ID,
    now: Date.now(),
    decode: decodeVerifiedDeleteReceipt,
  });
  if (
    !candidate ||
    candidate.marker !== scheduled.marker ||
    candidate.machineId !== scheduled.machineId
  )
    return false;
  return cleanupBoxdWorkspace(scheduled.sessionId, {
    expectedMachineId: scheduled.machineId,
    settleOnly: {
      userId: scheduled.userId,
      marker: candidate.marker,
      machineName: candidate.machineName,
      group: candidate.group,
    },
  });
}
