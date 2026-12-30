import "server-only";
import { getUserManagedFeatureAccess } from "@/lib/billing/managed-feature-access-server";
import { getRun } from "workflow/api";
import { startAutomationSchedulerControl } from "@/lib/release-admission/start";
import { automationSchedulerWorkflow } from "@/app/workflows/automation-scheduler";

// HTTP/API controls belong outside the workflow bundle. They use the database
// directly in Node; the workflow itself keeps I/O inside durable steps.
export async function cancelAutomationScheduler(
  schedulerRunId: string | null | undefined,
): Promise<void> {
  if (!schedulerRunId) return;
  try {
    await getRun(schedulerRunId).cancel({
      cancelReason: "Automation paused, updated, or deleted",
    });
  } catch {
    // Already completed or gone
  }
}

export async function ensureAutomationSchedulerRunning(
  automationId: string,
  opts?: { forceRestart?: boolean },
): Promise<string | null> {
  const { getAutomationById, updateAutomation } =
    await import("@/lib/db/automations");
  const automation = await getAutomationById(automationId);
  if (!automation || automation.status !== "active") {
    return null;
  }

  const access = await getUserManagedFeatureAccess(
    automation.userId,
    "automations",
  );
  if (!access.allowed) return null;

  if (automation.schedulerRunId) {
    if (opts?.forceRestart) {
      await cancelAutomationScheduler(automation.schedulerRunId);
    } else {
      return automation.schedulerRunId;
    }
  }

  const run = await startAutomationSchedulerControl(
    automationSchedulerWorkflow,
    [{ automationId }],
    {
      attributes: { automationId },
    },
  );
  await updateAutomation(automationId, { schedulerRunId: run.runId });
  return run.runId;
}

/** The periodic recovery sweep cannot prove a missing World record means no
 * dispatch exists. Observe only until durable scheduler start ownership is
 * available; even a terminal prior run is not an atomic replacement permit. */
export type SchedulerRecoveryState =
  | "inactive"
  | "missing-claim"
  | "live"
  | "terminal"
  | "unknown";

export async function observeAutomationSchedulerForRecovery(
  automationId: string,
): Promise<SchedulerRecoveryState> {
  const { getAutomationById } = await import("@/lib/db/automations");
  const prior = await getAutomationById(automationId);
  if (!prior || prior.status !== "active") return "inactive";
  if (!prior.schedulerRunId) return "missing-claim";
  let state: SchedulerRecoveryState;
  try {
    const status = await getRun(prior.schedulerRunId).status;
    state =
      status === "pending" || status === "running"
        ? "live"
        : status === "completed" ||
            status === "failed" ||
            status === "cancelled"
          ? "terminal"
          : "unknown";
  } catch {
    // Missing, expired or unavailable in this World is not proof of death.
    return "unknown";
  }
  const current = await getAutomationById(automationId);
  if (
    !current ||
    current.status !== "active" ||
    current.userId !== prior.userId ||
    current.schedulerRunId !== prior.schedulerRunId
  )
    return "unknown";
  return state;
}
