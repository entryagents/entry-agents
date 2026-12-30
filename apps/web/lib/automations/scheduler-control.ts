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
