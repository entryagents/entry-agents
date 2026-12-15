import { getWorkflowMetadata, sleep } from "workflow";
import { getRun, start } from "workflow/api";

const MAX_TICKS_PER_SCHEDULER_SEGMENT = 25;

async function readAutomationStateStep(automationId: string, myRunId: string) {
  "use step";

  const { getAutomationById, updateAutomation } =
    await import("@/lib/db/automations");
  const { computeNextRunAt } = await import("@/lib/automations/schedule");

  const automation = await getAutomationById(automationId);
  if (!automation || automation.status !== "active") {
    return { action: "exit" as const };
  }

  // Lease check: if a newer scheduler run owns this automation, exit cleanly
  if (automation.schedulerRunId && automation.schedulerRunId !== myRunId) {
    return { action: "exit" as const };
  }

  const now = new Date();
  let nextRunAt = automation.nextRunAt;
  if (!nextRunAt) {
    nextRunAt = computeNextRunAt(
      automation.scheduleType,
      automation.scheduleConfig,
      automation.timezone,
      now,
    );
    await updateAutomation(automation.id, {
      nextRunAt,
      schedulerRunId: myRunId,
    });
  } else if (!automation.schedulerRunId) {
    await updateAutomation(automation.id, { schedulerRunId: myRunId });
  }

  const delayMs = nextRunAt.getTime() - now.getTime();
  return {
    action: delayMs <= 1000 ? ("fire" as const) : ("sleep" as const),
    sleepUntilIso: nextRunAt.toISOString(),
  };
}

async function fireScheduledAutomationStep(
  automationId: string,
  myRunId: string,
) {
  "use step";

  const { getAutomationById, updateAutomation } =
    await import("@/lib/db/automations");
  const { computeNextRunAt } = await import("@/lib/automations/schedule");
  const { triggerAutomationRun } = await import("@/lib/automations/runner");

  const automation = await getAutomationById(automationId);
  if (!automation || automation.status !== "active") {
    return { active: false };
  }
  if (automation.schedulerRunId && automation.schedulerRunId !== myRunId) {
    return { active: false };
  }

  // Advance nextRunAt BEFORE triggering so overlapping retries never double-fire
  const nextRunAt = computeNextRunAt(
    automation.scheduleType,
    automation.scheduleConfig,
    automation.timezone,
    new Date(),
  );
  await updateAutomation(automation.id, { nextRunAt });

  await triggerAutomationRun({
    automation,
    triggerType: "scheduled",
  }).catch((err) => {
    console.error(
      `[automation-scheduler] Failed triggering ${automationId}:`,
      err,
    );
  });

  return { active: true };
}

async function handoffSchedulerSegmentStep(
  automationId: string,
  currentRunId: string,
) {
  "use step";

  const { getAutomationById, updateAutomation } =
    await import("@/lib/db/automations");

  const automation = await getAutomationById(automationId);
  if (
    !automation ||
    automation.status !== "active" ||
    (automation.schedulerRunId && automation.schedulerRunId !== currentRunId)
  ) {
    return;
  }

  const nextRun = await start(automationSchedulerWorkflow, [{ automationId }], {
    attributes: { automationId, previousSchedulerRunId: currentRunId },
  });
  await updateAutomation(automationId, { schedulerRunId: nextRun.runId });
}

export async function automationSchedulerWorkflow(params: {
  automationId: string;
}) {
  "use workflow";

  const { workflowRunId } = getWorkflowMetadata();

  for (let tick = 0; tick < MAX_TICKS_PER_SCHEDULER_SEGMENT; tick++) {
    const state = await readAutomationStateStep(
      params.automationId,
      workflowRunId,
    );
    if (state.action === "exit") {
      return;
    }

    if (state.action === "sleep") {
      await sleep(new Date(state.sleepUntilIso));
      // Re-verify lease & status after waking up
      const afterWake = await readAutomationStateStep(
        params.automationId,
        workflowRunId,
      );
      if (afterWake.action === "exit") {
        return;
      }
      if (afterWake.action === "sleep") {
        continue;
      }
    }

    const fired = await fireScheduledAutomationStep(
      params.automationId,
      workflowRunId,
    );
    if (!fired.active) {
      return;
    }
  }

  await handoffSchedulerSegmentStep(params.automationId, workflowRunId);
}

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

  if (automation.schedulerRunId) {
    if (opts?.forceRestart) {
      await cancelAutomationScheduler(automation.schedulerRunId);
    } else {
      return automation.schedulerRunId;
    }
  }

  const run = await start(automationSchedulerWorkflow, [{ automationId }], {
    attributes: { automationId },
  });
  await updateAutomation(automationId, { schedulerRunId: run.runId });
  return run.runId;
}
