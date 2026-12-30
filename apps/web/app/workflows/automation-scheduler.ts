import { getWorkflowMetadata, sleep } from "workflow";
import { startAutomationSchedulerSuccessor } from "@/lib/release-admission/start";

const MAX_TICKS_PER_SCHEDULER_SEGMENT = 25;

async function readAutomationStateStep(
  automationId: string,
  myRunId: string,
  launchClaim?: string,
) {
  "use step";

  const { getAutomationById, compareAndSetAutomationScheduler } =
    await import("@/lib/db/automations");
  const { computeNextRunAt } = await import("@/lib/automations/schedule");

  let automation = await getAutomationById(automationId);
  if (!automation || automation.status !== "active") {
    return { action: "exit" as const };
  }

  const { getUserManagedFeatureAccess } =
    await import("@/lib/billing/managed-feature-access-server");
  const access = await getUserManagedFeatureAccess(
    automation.userId,
    "automations",
  );
  if (!access.allowed) return { action: "exit" as const };

  // A nominated successor can wake before start() returns.
  if (automation.schedulerRunId !== myRunId) {
    if (
      !launchClaim ||
      !launchClaim.startsWith("pending-scheduler:") ||
      automation.schedulerRunId !== launchClaim
    )
      return { action: "exit" as const };
    const adopted = await compareAndSetAutomationScheduler(
      automationId,
      automation,
      { schedulerRunId: myRunId },
    );
    if (!adopted) {
      const current = await getAutomationById(automationId);
      if (
        !current ||
        current.status !== "active" ||
        current.schedulerRunId !== myRunId
      )
        return { action: "exit" as const };
      automation = current;
    } else automation = adopted;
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
    if (
      !(await compareAndSetAutomationScheduler(automation.id, automation, {
        nextRunAt,
      }))
    )
      return { action: "exit" as const };
  }

  const delayMs = nextRunAt.getTime() - now.getTime();
  return {
    action: delayMs <= 0 ? ("fire" as const) : ("sleep" as const),
    sleepUntilIso: nextRunAt.toISOString(),
  };
}

async function fireScheduledAutomationStep(
  automationId: string,
  myRunId: string,
) {
  "use step";

  const { getAutomationById, compareAndSetAutomationScheduler } =
    await import("@/lib/db/automations");
  const { computeNextRunAt } = await import("@/lib/automations/schedule");
  const { triggerAutomationRun } = await import("@/lib/automations/runner");

  const automation = await getAutomationById(automationId);
  if (!automation || automation.status !== "active") {
    return { active: false };
  }
  if (automation.schedulerRunId !== myRunId) {
    return { active: false };
  }

  const { getUserManagedFeatureAccess } =
    await import("@/lib/billing/managed-feature-access-server");
  const access = await getUserManagedFeatureAccess(
    automation.userId,
    "automations",
  );
  if (!access.allowed) return { active: false };

  // Atomically claim this due time for the current owner; downstream trigger
  // ambiguity still requires a separate durable receipt.
  const now = new Date();
  if (!automation.nextRunAt || automation.nextRunAt.getTime() > now.getTime())
    return { active: true };
  const nextRunAt = computeNextRunAt(
    automation.scheduleType,
    automation.scheduleConfig,
    automation.timezone,
    now,
  );
  if (nextRunAt.getTime() <= automation.nextRunAt.getTime())
    return { active: false };
  if (
    !(await compareAndSetAutomationScheduler(automation.id, automation, {
      nextRunAt,
    }))
  )
    return { active: false };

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

  const { getAutomationById, compareAndSetAutomationScheduler } =
    await import("@/lib/db/automations");

  const automation = await getAutomationById(automationId);
  if (
    !automation ||
    automation.status !== "active" ||
    automation.schedulerRunId !== currentRunId
  ) {
    return;
  }

  const { getUserManagedFeatureAccess } =
    await import("@/lib/billing/managed-feature-access-server");
  const access = await getUserManagedFeatureAccess(
    automation.userId,
    "automations",
  );
  if (!access.allowed) return;

  const claim = "pending-scheduler:" + crypto.randomUUID();
  if (
    !(await compareAndSetAutomationScheduler(automationId, automation, {
      schedulerRunId: claim,
    }))
  )
    return;
  const nextRun = await startAutomationSchedulerSuccessor(
    automationSchedulerWorkflow,
    [{ automationId, launchClaim: claim }],
    {
      attributes: { automationId, previousSchedulerRunId: currentRunId },
    },
  );
  const observed = await getAutomationById(automationId);
  if (observed?.status === "active" && observed.schedulerRunId === claim)
    await compareAndSetAutomationScheduler(automationId, observed, {
      schedulerRunId: nextRun.runId,
    });
}

export async function automationSchedulerWorkflow(params: {
  automationId: string;
  launchClaim?: string;
}) {
  "use workflow";

  const { workflowRunId } = getWorkflowMetadata();

  for (let tick = 0; tick < MAX_TICKS_PER_SCHEDULER_SEGMENT; tick++) {
    const state = await readAutomationStateStep(
      params.automationId,
      workflowRunId,
      params.launchClaim,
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
        params.launchClaim,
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
