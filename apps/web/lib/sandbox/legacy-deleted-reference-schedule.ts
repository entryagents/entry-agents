import "server-only";
import { and, sql } from "drizzle-orm";
import { startLegacyDeletedReferenceReconciliation } from "@/lib/release-admission/start";
import { archiveSandboxStopWorkflow } from "@/app/workflows/archive-sandbox-stop";
import { db } from "@/lib/db/client";
import { sessions } from "@/lib/db/schema";
import type { ScheduledLegacyDeletedReference } from "./legacy-deleted-reference";

/** Bounded existing maintenance: no inline provider lookup on admission or
 * sweeping unbounded history. Scheduler retries never dispatch a DELETE. */
export async function scheduleLegacyDeletedReferences(): Promise<number> {
  const host = process.env.ENTRY_HOSTING_BOXD_MACHINE_ID?.trim();
  const org = process.env.ENTRY_BOXD_BILLING_ORG_ID?.trim();
  const endpoint = process.env.BOXD_BASE_URL ?? process.env.BOXD_API_URL;
  if (!host || !org || !endpoint?.startsWith("https://")) return 0;
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const rows = await db
    .select({
      sessionId: sessions.id,
      userId: sessions.userId,
      lifecycleVersion: sessions.lifecycleVersion,
      machineId: sql<string>`${sessions.sandboxState}->>'machineId'`,
      machineName: sql<string>`${sessions.sandboxState}->>'machineName'`,
    })
    .from(sessions)
    .where(
      and(
        sql`${sessions.sandboxState}->>'type' = 'boxd'`,
        sql`NULLIF(${sessions.sandboxState}->>'machineId','') IS NOT NULL`,
        sql`NULLIF(${sessions.sandboxState}->>'machineName','') IS NOT NULL`,
        sql`${sessions.sandboxState}->>'machineId' <> ${host}`,
        sql`${sessions.status} <> 'running'`,
        sql`${sessions.lifecycleRunId} IS NULL`,
        sql`${sessions.activeSandboxCommand} IS NULL`,
        sql`${sessions.sandboxProvisioningRunId} IS NULL`,
        sql`coalesce(${sessions.lifecycleState},'') NOT IN ('hibernating','restoring','migrating','provisioning')`,
        sql`greatest(coalesce(${sessions.lastActivityAt},timestamp 'epoch'),${sessions.updatedAt},${sessions.createdAt}) <= ${new Date(now - 25 * 60_000).toISOString()}`,
      ),
    )
    .orderBy(
      sql`md5((${sessions.sandboxState}->>'machineId') || ${day})`,
      sessions.id,
    )
    .limit(8);
  let scheduled = 0;
  let attempted = 0;
  const seen = new Set<string>();
  for (const row of rows) {
    if (attempted >= 2) break;
    if (!row.machineId || !row.machineName || row.machineId === host) continue;
    const key = JSON.stringify([row.userId, row.machineId]);
    if (seen.has(key)) continue;
    seen.add(key);
    attempted++;
    try {
      await startLegacyDeletedReferenceReconciliation(
        archiveSandboxStopWorkflow,
        [
          row.sessionId,
          "[Legacy deletion reconciliation]",
          {
            ...row,
            kind: "legacy-deleted-reference",
          } satisfies ScheduledLegacyDeletedReference,
        ],
      );
      scheduled++;
    } catch {
      // No inline fallback or fresh provider retry.
    }
  }
  return scheduled;
}
