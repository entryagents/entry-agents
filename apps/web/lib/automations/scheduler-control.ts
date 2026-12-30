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
  if (!schedulerRunId || schedulerRunId.startsWith("pending-scheduler:"))
    return;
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
  const { getAutomationById, compareAndSetAutomationScheduler } =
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

  const prior = automation.schedulerRunId;
  // Missing start acknowledgement does not prove no workflow exists.
  if (prior?.startsWith("pending-scheduler:")) return null;
  if (prior && !opts?.forceRestart) return prior;
  if (prior) {
    // A cancellation request or a missing record is not terminal proof.
    try {
      const old = getRun(prior);
      let state = await old.status;
      if (state === "pending" || state === "running") {
        await cancelAutomationScheduler(prior);
        state = await old.status;
      }
      if (state !== "completed" && state !== "failed" && state !== "cancelled")
        return null;
    } catch {
      return null;
    }
  }
  const claim = "pending-scheduler:" + crypto.randomUUID();
  if (
    !(await compareAndSetAutomationScheduler(automationId, automation, {
      schedulerRunId: claim,
    }))
  )
    return null;
  const run = await startAutomationSchedulerControl(
    automationSchedulerWorkflow,
    [{ automationId, launchClaim: claim }],
    { attributes: { automationId } },
  );
  const observed = await getAutomationById(automationId);
  if (observed?.status !== "active") return null;
  if (observed.schedulerRunId === run.runId) return run.runId;
  if (observed.schedulerRunId !== claim) return null;
  if (
    await compareAndSetAutomationScheduler(automationId, observed, {
      schedulerRunId: run.runId,
    })
  )
    return run.runId;
  const latest = await getAutomationById(automationId);
  return latest?.status === "active" && latest.schedulerRunId === run.runId
    ? run.runId
    : null;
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
  if (prior.schedulerRunId.startsWith("pending-scheduler:")) return "unknown";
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
