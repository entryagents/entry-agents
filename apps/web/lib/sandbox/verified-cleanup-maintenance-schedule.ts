import "server-only";
import { and, eq, sql } from "drizzle-orm";
import { startVerifiedCleanupReceiptSettlement } from "@/lib/release-admission/start";
import { archiveSandboxStopWorkflow } from "@/app/workflows/archive-sandbox-stop";
import { db } from "@/lib/db/client";
import { sessions } from "@/lib/db/schema";
import { decodeVerifiedDeleteReceipt } from "@entry-agents/sandbox";
import type { ScheduledReceiptSettlement } from "./admission-receipt-settlement";

/** Existing daily authenticated maintenance only. Select at most 8 small
 * metadata records, start at most 2 existing durable workflow runs. No
 * inline fallback or provider I/O; unknown receipts remain held. */
export async function schedulePendingReceiptSettlements(): Promise<number> {
  const protectedMachineId = process.env.ENTRY_HOSTING_BOXD_MACHINE_ID?.trim();
  if (!protectedMachineId) return 0;
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const machineId = sql<string>`${sessions.sandboxState}->>'machineId'`;
  // Bound distinct retained machines, not alias session rows. Settlement
  // still rechecks the complete exact group under locks before any effect.
  const candidates = db
    .selectDistinctOn([sessions.userId, machineId], {
      sessionId: sessions.id,
      userId: sessions.userId,
      lifecycleVersion: sessions.lifecycleVersion,
      marker: sessions.lifecycleRunId,
      machineId: machineId.as("candidate_machine_id"),
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.lifecycleState, "hibernating"),
        sql`${sessions.lifecycleRunId} LIKE 'verified-cleanup:delete:v2:%'`,
        sql`${sessions.sandboxState}->>'type' = 'boxd'`,
        sql`NULLIF(${sessions.sandboxState}->>'machineId','') IS NOT NULL`,
        sql`${sessions.sandboxState}->>'machineId' <> ${protectedMachineId}`,
        sql`${sessions.snapshotCreatedAt} <= ${new Date(now - 25 * 60_000).toISOString()}`,
        sql`${sessions.snapshotCreatedAt} >= ${new Date(now - 365 * 86400_000).toISOString()}`,
      ),
    )
    .orderBy(sessions.userId, machineId, sessions.id)
    .as("receipt_candidates");
  const rows = await db
    .select({
      sessionId: candidates.sessionId,
      userId: candidates.userId,
      lifecycleVersion: candidates.lifecycleVersion,
      marker: candidates.marker,
      machineId: candidates.machineId,
    })
    .from(candidates)
    .orderBy(sql`md5(${candidates.marker} || ${day})`, candidates.sessionId)
    .limit(8);
  const seen = new Set<string>();
  let scheduled = 0;
  let attempted = 0;
  for (const row of rows) {
    if (attempted >= 2) break;
    if (!row.marker || !decodeVerifiedDeleteReceipt(row.marker)) continue;
    const key = JSON.stringify([row.userId, row.machineId]);
    if (seen.has(key)) continue;
    seen.add(key);
    attempted++;
    try {
      await startVerifiedCleanupReceiptSettlement(archiveSandboxStopWorkflow, [
        row.sessionId,
        "[Verified receipt reconciliation]",
        { ...row, marker: row.marker } satisfies ScheduledReceiptSettlement,
      ]);
      scheduled++;
    } catch {
      // No inline fallback or provider retry. Revisit in next maintenance run.
    }
  }
  return scheduled;
}
