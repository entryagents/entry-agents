import { NextResponse } from "next/server";
import { getAdminModelAlerts } from "@/lib/db/admin-activity";
import {
  getStuckArchivedSessions,
  getRetainedArchivedBoxdMachineCount,
  getOverdueRetainedBoxdMachineCount,
} from "@/lib/db/sessions";
import { kickArchiveSandboxStopWorkflow } from "@/lib/sandbox/archive-sandbox-kick";
import { reapExpiredBoxdSnapshots } from "@/lib/sandbox/snapshot-retention";
import { observeAutomationSchedulerForRecovery } from "@/lib/automations/scheduler-control";
import { listOverdueActiveAutomations } from "@/lib/db/automations";
import { checkAndNotifyTelegramAlerts } from "@/lib/telegram-alerts";

export const dynamic = "force-dynamic";

/**
 * Once-daily Vercel Cron backstop for model-health Telegram alerts (see
 * vercel.json -- Hobby plan caps cron frequency at once/day). The admin
 * dashboard's client-side poll (lib/admin/actions.ts -> getAdminAlerts())
 * already delivers near-real-time alerts whenever someone has the
 * dashboard open; this route just guarantees at least one check per day
 * even if nobody does.
 *
 * Also re-kicks the durable archive-sandbox-stop workflow for any session
 * stuck half-archived (see getStuckArchivedSessions) -- a backstop for the
 * "Manila" incident where that background job apparently never ran at
 * all. The workflow itself is durable, but if `start()` was never even
 * called successfully (or the run silently vanished before the platform
 * ever picked it up), nothing else would notice, so this sweep exists to
 * catch and retry that specific gap. Reusing this existing daily cron
 * slot instead of adding a new one since Hobby plan cron jobs are capped
 * at once/day each.
 */
export async function GET(req: Request) {
  // SECURITY FIX (2026-08-27, pentest finding): this used to fail OPEN
  // -- `if (cronSecret) { ...check... }` skipped the entire auth check
  // whenever CRON_SECRET was unset (accidentally removed from env,
  // never configured on a preview deployment, etc.), silently turning
  // this into a real unauthenticated endpoint. That's the wrong
  // failure mode for an auth guard on a route that spends real money /
  // mutates real state -- fail closed instead: no secret configured
  // means no request gets through, full stop.
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    return NextResponse.json(
      { error: "Server misconfigured: CRON_SECRET is not set" },
      { status: 500 },
    );
  }
  const authHeader = req.headers.get("authorization");
  if (authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let stuckSessionsRekicked = 0;
  try {
    const stuckSessions = await getStuckArchivedSessions();
    for (const stuck of stuckSessions) {
      kickArchiveSandboxStopWorkflow(stuck.id, "[Cron reconciliation]");
      stuckSessionsRekicked += 1;
    }
    if (stuckSessions.length > 0) {
      console.warn(
        `[cron/telegram-alerts] Re-kicked archive-sandbox-stop for ${stuckSessions.length} stuck session(s): ${stuckSessions
          .map((s) => s.id)
          .join(", ")}`,
      );
    }
  } catch (err) {
    console.error(
      "[cron/telegram-alerts] stuck-session reconciliation failed:",
      err,
    );
  }

  // Verified Boxd deletion remains isolated-canary only. Count database
  // references without issuing provider requests or retrying a permanent
  // safety refusal. Legacy snapshot URLs do not prove a current R2 backup.
  let retainedArchivedBoxdMachineCount: number | null = null;
  try {
    retainedArchivedBoxdMachineCount =
      await getRetainedArchivedBoxdMachineCount();
    if (retainedArchivedBoxdMachineCount > 0) {
      console.warn(
        "[cron/telegram-alerts] Archived Boxd machine references retained:",
        retainedArchivedBoxdMachineCount,
      );
    }
  } catch (error) {
    console.error("[cron/telegram-alerts] retained Boxd count failed:", error);
  }

  // Surface idle-timeout records that are not covered by the archive/receipt
  // sweep. The count is DB metadata only: never use it to free capacity.
  let overdueRetainedBoxdMachineCount: number | null = null;
  try {
    overdueRetainedBoxdMachineCount =
      await getOverdueRetainedBoxdMachineCount();
    if (overdueRetainedBoxdMachineCount > 0) {
      console.warn(
        "[cron/telegram-alerts] Overdue Boxd machine references without cleanup workers:",
        overdueRetainedBoxdMachineCount,
      );
    }
  } catch {
    console.warn(
      "[cron/telegram-alerts] Overdue Boxd reference count unavailable",
    );
  }

  let receiptSettlementsScheduled = 0;
  try {
    const { schedulePendingReceiptSettlements } =
      await import("@/lib/sandbox/verified-cleanup-maintenance-schedule");
    receiptSettlementsScheduled = await schedulePendingReceiptSettlements();
  } catch (error) {
    console.error(
      "[cron/telegram-alerts] receipt reconciliation failed:",
      error,
    );
  }

  let legacyReferenceSettlementsScheduled = 0;
  try {
    const { scheduleLegacyDeletedReferences } =
      await import("@/lib/sandbox/legacy-deleted-reference-schedule");
    legacyReferenceSettlementsScheduled =
      await scheduleLegacyDeletedReferences();
  } catch {
    console.warn(
      "[cron/telegram-alerts] Legacy reference reconciliation unavailable",
    );
  }

  const overdueAutomationsRekicked = 0;
  let overdueAutomationsHeld: number | null = null;
  try {
    const overdueAutomations = await listOverdueActiveAutomations(10);
    overdueAutomationsHeld = 0;
    for (const auto of overdueAutomations) {
      const state = await observeAutomationSchedulerForRecovery(auto.id).catch(
        () => "unknown" as const,
      );
      if (state !== "inactive") overdueAutomationsHeld += 1;
    }
  } catch (err) {
    console.error(
      "[cron/telegram-alerts] overdue automation reconciliation failed:",
      err,
    );
  }

  let automaticReviewsReconciled = 0;
  try {
    const { reconcileDeferredAutomaticReviews } =
      await import("@/lib/automations/runner");
    automaticReviewsReconciled = await reconcileDeferredAutomaticReviews();
  } catch (err) {
    console.error(
      "[cron/telegram-alerts] automatic review reconciliation failed:",
      err,
    );
  }

  let expiredAutoDecisionsDeleted: number | null = null;
  try {
    const { pruneExpiredAutoDecisions } =
      await import("@/lib/model-routing/auto-observation-store");
    expiredAutoDecisionsDeleted = await pruneExpiredAutoDecisions();
  } catch {
    console.warn(
      "[cron/telegram-alerts] Auto observation retention unavailable",
    );
  }

  let expiredSnapPilotPayloadsCleared: number | null = null;
  try {
    const { pruneExpiredSnapPilotData } =
      await import("@/lib/model-routing/snap-runtime-store");
    expiredSnapPilotPayloadsCleared = await pruneExpiredSnapPilotData();
  } catch {
    console.warn("[cron/telegram-alerts] Snap pilot retention unavailable");
  }

  let expiredSnapshotsDeleted = 0;
  let legacySnapshotCleanupDisabled: boolean | null = null;
  try {
    const reaped = await reapExpiredBoxdSnapshots();
    expiredSnapshotsDeleted = reaped.deletedNames.length;
    legacySnapshotCleanupDisabled = reaped.legacyCleanupDisabled;
    if (expiredSnapshotsDeleted > 0) {
      console.log(
        `[cron/telegram-alerts] Reaped ${expiredSnapshotsDeleted} expired Boxd snapshot(s): ${reaped.deletedNames.join(", ")}`,
      );
    }
  } catch (err) {
    console.error("[cron/telegram-alerts] snapshot reaper failed:", err);
  }

  try {
    const alerts = await getAdminModelAlerts();
    await checkAndNotifyTelegramAlerts(alerts);
    return NextResponse.json({
      ok: true,
      alertCount: alerts.length,
      stuckSessionsRekicked,
      retainedArchivedBoxdMachineCount,
      overdueRetainedBoxdMachineCount,
      receiptSettlementsScheduled,
      legacyReferenceSettlementsScheduled,
      overdueAutomationsRekicked,
      overdueAutomationsHeld,
      automaticReviewsReconciled,
      expiredAutoDecisionsDeleted,
      expiredSnapPilotPayloadsCleared,
      expiredSnapshotsDeleted,
      legacySnapshotCleanupDisabled,
    });
  } catch (err) {
    console.error("[cron/telegram-alerts] failed:", err);
    return NextResponse.json(
      {
        ok: false,
        stuckSessionsRekicked,
        retainedArchivedBoxdMachineCount,
        overdueRetainedBoxdMachineCount,
        expiredSnapshotsDeleted,
        legacySnapshotCleanupDisabled,
      },
      { status: 500 },
    );
  }
}
