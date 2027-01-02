import "server-only";
import { and, sql } from "drizzle-orm";
import { startLegacyDeletedReferenceReconciliation } from "@/lib/release-admission/start";
import { archiveSandboxStopWorkflow } from "@/app/workflows/archive-sandbox-stop";
import { db } from "@/lib/db/client";
import { chats, sessions } from "@/lib/db/schema";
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
  const machineId = sql<string>`${sessions.sandboxState}->>'machineId'`;
  // Bound distinct retained machines, not alias session rows. Settlement
  // still rechecks the complete exact group under locks before any effect.
  const candidates = db
    .selectDistinctOn([sessions.userId, machineId], {
      sessionId: sessions.id,
      userId: sessions.userId,
      lifecycleVersion: sessions.lifecycleVersion,
      machineId: machineId.as("candidate_machine_id"),
      machineName: sql<string>`${sessions.sandboxState}->>'machineName'`.as(
        "candidate_machine_name",
      ),
    })
    .from(sessions)
    .where(
      and(
        sql`${sessions.sandboxState}->>'type' = 'boxd'`,
        sql`NULLIF(${sessions.sandboxState}->>'machineId','') IS NOT NULL`,
        sql`NULLIF(${sessions.sandboxState}->>'machineName','') IS NOT NULL`,
        sql`${sessions.sandboxState}->>'machineId' <> ${host}`,
        // A stale aggregate "running" status must not strand a genuinely
        // terminal hibernated reference. This is candidate selection only;
        // settlement repeats the evidence under the exact owner/group locks.
        sql`(
          ${sessions.status} <> 'running'
          OR (
            ${sessions.status} = 'running'
            AND ${sessions.lifecycleState} = 'hibernated'
            AND EXISTS (
              SELECT 1 FROM ${chats}
              WHERE ${chats.sessionId} = ${sessions.id}
              AND ${chats.status} IN ('completed','failed','cancelled')
            )
            AND NOT EXISTS (
              SELECT 1 FROM ${chats}
              WHERE ${chats.sessionId} = ${sessions.id}
              AND (
                ${chats.activeStreamId} IS NOT NULL
                OR ${chats.status} NOT IN ('idle','completed','failed','cancelled')
              )
            )
          )
        )`,
        sql`${sessions.lifecycleRunId} IS NULL`,
        sql`${sessions.activeSandboxCommand} IS NULL`,
        sql`${sessions.sandboxProvisioningRunId} IS NULL`,
        sql`coalesce(${sessions.lifecycleState},'') NOT IN ('hibernating','restoring','migrating','provisioning')`,
        sql`greatest(coalesce(${sessions.lastActivityAt},timestamp 'epoch'),${sessions.updatedAt},${sessions.createdAt}) <= ${new Date(now - 25 * 60_000).toISOString()}`,
      ),
    )
    .orderBy(sessions.userId, machineId, sessions.id)
    .as("legacy_candidates");
  const rows = await db
    .select({
      sessionId: candidates.sessionId,
      userId: candidates.userId,
      lifecycleVersion: candidates.lifecycleVersion,
      machineId: candidates.machineId,
      machineName: candidates.machineName,
    })
    .from(candidates)
    .orderBy(sql`md5(${candidates.machineId} || ${day})`, candidates.sessionId)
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
