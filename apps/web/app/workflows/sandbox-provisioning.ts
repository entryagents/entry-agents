import { getWorkflowMetadata, sleep } from "workflow";
import type { SandboxState } from "@entry-agents/sandbox";
import type { ProvisioningBlocker } from "@/lib/sandbox/provisioning-blockers";

type ProvisioningTerminalResult =
  | { skipped: true; reason: string; blocker?: ProvisioningBlocker }
  | { skipped: false; sandboxState: SandboxState };
type ProvisioningStepResult =
  | ProvisioningTerminalResult
  | { waiting: true; queueId: string };

const CAPACITY_WAIT_INTERVAL = "15s";
// Queue rows expire at 30 minutes. Bound the workflow too in case the DB
// service fails to remove an expired row.
const MAX_CAPACITY_WAITS = 120;

async function runProvisioning(
  sessionId: string,
  runId: string,
  expectedQueueId: string | null,
  firstAttempt: boolean,
  queueOnCapacity: boolean,
): Promise<ProvisioningStepResult> {
  "use step";

  const [
    { toErrorMessage },
    {
      claimSessionSandboxProvisioningRunId,
      clearSessionSandboxProvisioningRunIdIfOwned,
      failSessionSandboxProvisioningRunIfOwned,
      getSessionById,
    },
    { provisionSessionSandbox, SessionArchivedDuringProvisioningError },
    {
      classifyProvisioningBlocker,
      getUnchangedProvisioningBlocker,
      ProvisioningClaimRetainedError,
    },
    {
      SandboxCapacityQueuedError,
      SandboxAdmissionCancelledError,
      SandboxAdmissionRecoveryRequiredError,
    },
  ] = await Promise.all([
    import("@entry-agents/sandbox"),
    import("@/lib/db/sessions"),
    import("@/lib/sandbox/provisioning"),
    import("@/lib/sandbox/provisioning-blockers"),
    import("@/lib/sandbox/admission-errors"),
  ]);

  const session = await getSessionById(sessionId);
  if (!session) {
    return { skipped: true, reason: "session-not-found" };
  }
  // A sleeping workflow may not reacquire a cleared claim or a replacement
  // queue: cancellation/expiry are terminal, never a fresh provisioning intent.
  if (
    expectedQueueId &&
    !firstAttempt &&
    session.sandboxProvisioningRunId !== runId
  ) {
    return { skipped: true, reason: "run-replaced" };
  }
  if (session.status === "archived") {
    if (expectedQueueId && session.sandboxProvisioningRunId === runId) {
      const { cancelSandboxAdmission } =
        await import("@/lib/db/sandbox-admissions");
      await cancelSandboxAdmission({
        userId: session.userId,
        sessionId,
        queueId: expectedQueueId,
      });
    }
    await clearSessionSandboxProvisioningRunIdIfOwned(sessionId, runId, true);
    return { skipped: true, reason: "session-archived" };
  }
  if (session.sandboxProvisioningRunId === null) {
    if (expectedQueueId) {
      const { getSandboxAdmissionBySessionId } =
        await import("@/lib/db/sandbox-admissions");
      const admission = await getSandboxAdmissionBySessionId({
        userId: session.userId,
        sessionId,
      });
      if (
        admission?.queueId !== expectedQueueId ||
        admission.status !== "waiting"
      )
        return { skipped: true, reason: "capacity-cancelled" };
    }
    const blocked = await getUnchangedProvisioningBlocker(session, async () => {
      const { getUserGitHubToken } = await import("@/lib/github/token");
      return Boolean(await getUserGitHubToken(session.userId));
    });
    if (blocked)
      return { skipped: true, reason: "blocked-setup", blocker: blocked };
    const claimed = await claimSessionSandboxProvisioningRunId(
      sessionId,
      runId,
      session.updatedAt,
    );
    if (!claimed) {
      // start() can return while this worker is still claiming. The caller
      // and worker claim the exact same run ID. Losing that CAS does not mean
      // another run won: a same-run claim is valid ownership and must proceed.
      const latest = await getSessionById(sessionId);
      if (!latest || latest.sandboxProvisioningRunId !== runId)
        return { skipped: true, reason: "run-replaced" };
      if (latest.status === "archived") {
        // The archive may have won after our original read. As in the
        // archived branch above, cancel only this worker's exact waiting
        // queue (the admission helper does not remove reserved/uncertain IO).
        if (expectedQueueId) {
          const { cancelSandboxAdmission } =
            await import("@/lib/db/sandbox-admissions");
          await cancelSandboxAdmission({
            userId: latest.userId,
            sessionId,
            queueId: expectedQueueId,
          });
        }
        await clearSessionSandboxProvisioningRunIdIfOwned(
          sessionId,
          runId,
          true,
        );
        return { skipped: true, reason: "session-archived" };
      }
      // A changed lifecycle is not authority to consume or abandon a queue.
      // Retain ownership evidence, and do not dispatch from this stale step.
      if (latest.lifecycleState !== "provisioning")
        return { skipped: true, reason: "run-replaced" };
    }
  } else if (session.sandboxProvisioningRunId !== runId) {
    return { skipped: true, reason: "run-replaced" };
  }

  // A failed failure-CAS is not authority to erase a still-retained claim.
  // Only a positively archived, lifecycle-unclaimed row can release it.
  const observeFailedOwnership = async () => {
    if (
      await clearSessionSandboxProvisioningRunIdIfOwned(
        sessionId,
        runId,
        true,
      ).catch(() => false)
    )
      return "run-replaced" as const;
    const latest = await getSessionById(sessionId).catch(() => undefined);
    return latest && latest.sandboxProvisioningRunId !== runId
      ? ("run-replaced" as const)
      : ("provisioning-owner-unverified" as const);
  };

  try {
    const result = await provisionSessionSandbox({
      sessionId,
      provisioningRunId: runId,
      ...(expectedQueueId ? { expectedQueueId } : {}),
      ...(queueOnCapacity ? {} : { queueOnCapacity: false }),
    });
    await clearSessionSandboxProvisioningRunIdIfOwned(sessionId, runId);
    return {
      skipped: false,
      sandboxState: result.sandboxState,
    };
  } catch (error) {
    if (error instanceof ProvisioningClaimRetainedError) {
      return { skipped: true, reason: "provisioning-owner-unverified" };
    }
    if (error instanceof SessionArchivedDuringProvisioningError) {
      await clearSessionSandboxProvisioningRunIdIfOwned(sessionId, runId, true);
      return { skipped: true, reason: "session-archived" };
    }

    if (error instanceof SandboxCapacityQueuedError) {
      const current = await getSessionById(sessionId);
      if (
        current?.sandboxProvisioningRunId === runId &&
        current.status === "archived"
      ) {
        const { cancelSandboxAdmission } =
          await import("@/lib/db/sandbox-admissions");
        await cancelSandboxAdmission({
          userId: current.userId,
          sessionId,
          queueId: error.queueId,
        });
        await clearSessionSandboxProvisioningRunIdIfOwned(
          sessionId,
          runId,
          true,
        );
        return { skipped: true, reason: "session-archived" };
      }
      if (current?.sandboxProvisioningRunId !== runId) {
        // A successor may have taken the same session's waiting request.
        // Do not cancel somebody else's queue or clear their run claim.
        return { skipped: true, reason: "run-replaced" };
      }
      if (expectedQueueId && error.queueId !== expectedQueueId) {
        const cancelled = new SandboxAdmissionCancelledError();
        const persisted = await failSessionSandboxProvisioningRunIfOwned(
          sessionId,
          runId,
          cancelled.message,
          session,
        );
        return {
          skipped: true,
          reason: persisted
            ? "capacity-cancelled"
            : await observeFailedOwnership(),
        };
      }
      // Return across the Workflow step boundary: execution sleeps durably
      // outside the Node provisioning step, retaining its claim and FIFO row.
      return { waiting: true as const, queueId: error.queueId };
    }
    if (
      error instanceof SandboxAdmissionCancelledError ||
      error instanceof SandboxAdmissionRecoveryRequiredError
    ) {
      const persisted = await failSessionSandboxProvisioningRunIfOwned(
        sessionId,
        runId,
        error.message,
        session,
      );
      return {
        skipped: true,
        reason: persisted
          ? error instanceof SandboxAdmissionCancelledError
            ? "capacity-cancelled"
            : "admission-recovery-required"
          : await observeFailedOwnership(),
      };
    }

    // Use toErrorMessage() (not bare error.message) so the persisted
    // lifecycleError carries the real API response body -- the Modal SDK
    // keeps .message generic ("Status code 400 is not ok") and puts the
    // actual cause on separate .text/.json properties. Same
    // generic-message gap as the earlier Vercel-era incidents, so the
    // helper stayed provider-neutral and moved into the sandbox
    // package root.
    const message = await toErrorMessage(error);
    const { isSandboxCapacityUnavailableMessage } =
      await import("@/lib/sandbox/capacity-error");
    if (isSandboxCapacityUnavailableMessage(message)) {
      const persisted = await failSessionSandboxProvisioningRunIfOwned(
        sessionId,
        runId,
        message,
        session,
      );
      // Capacity is temporary. End the current attempt, not the caller's
      // work or existing sandboxes; a later explicit kick may retry it.
      // An impossible VM size or provider-level refusal is not a FIFO wait.
      return {
        skipped: true,
        reason: persisted
          ? "capacity-unavailable"
          : await observeFailedOwnership(),
      };
    }
    const blocker = classifyProvisioningBlocker(message);
    if (blocker) {
      const persisted = await failSessionSandboxProvisioningRunIfOwned(
        sessionId,
        runId,
        message,
        session,
      );
      // An archive can win while this run still owns the provisioning ID.
      // Release only an archived row without a retained lifecycle owner.
      // Any other stale failure preserves the original provisioning marker.
      // Returning a terminal step result prevents Workflow SDK retries for
      // deterministic setup errors; consumers read the failed lifecycle.
      return persisted
        ? { skipped: true, reason: "blocked-setup", blocker }
        : { skipped: true, reason: await observeFailedOwnership() };
    }
    const persisted = await failSessionSandboxProvisioningRunIfOwned(
      sessionId,
      runId,
      message,
      session,
    );
    if (!persisted) {
      return { skipped: true, reason: await observeFailedOwnership() };
    }
    // A genuine failure owned by this run still reaches Workflow's normal
    // retry policy; a stale failure cannot overwrite a successor's state.
    throw error;
  }
}

async function expireCapacityWait(
  sessionId: string,
  runId: string,
  queueId: string,
): Promise<ProvisioningTerminalResult> {
  "use step";
  const [
    {
      getSessionById,
      failSessionSandboxProvisioningRunIfOwned,
      clearSessionSandboxProvisioningRunIdIfOwned,
    },
    { cancelSandboxAdmission, getSandboxAdmissionBySessionId },
    { SandboxAdmissionCancelledError },
  ] = await Promise.all([
    import("@/lib/db/sessions"),
    import("@/lib/db/sandbox-admissions"),
    import("@/lib/sandbox/admission-errors"),
  ]);
  const current = await getSessionById(sessionId);
  if (!current || current.sandboxProvisioningRunId !== runId)
    return { skipped: true, reason: "run-replaced" };
  // Only waiting rows may be canceled. A reservation (provider actions may
  // already be in flight) must not be released by an old queue timeout.
  const cancelled = await cancelSandboxAdmission({
    userId: current.userId,
    sessionId,
    queueId,
  });
  if (!cancelled) {
    const admission = await getSandboxAdmissionBySessionId({
      userId: current.userId,
      sessionId,
    });
    if (admission?.queueId === queueId && admission.status !== "waiting") {
      // Not ours to interrupt; a reservation may have left the queue while
      // this workflow woke. Clear only our claim, never mark the VM failed.
      await clearSessionSandboxProvisioningRunIdIfOwned(sessionId, runId);
      return { skipped: true, reason: "capacity-request-no-longer-waiting" };
    }
  }
  const persisted = await failSessionSandboxProvisioningRunIfOwned(
    sessionId,
    runId,
    new SandboxAdmissionCancelledError().message,
    current,
  );
  return {
    skipped: true,
    reason: persisted ? "capacity-cancelled" : "run-replaced",
  };
}

export async function sandboxProvisioningWorkflow(
  sessionId: string,
  initialQueueId: string | null = null,
  queueOnCapacity = true,
): Promise<ProvisioningTerminalResult> {
  "use workflow";

  const { workflowRunId } = getWorkflowMetadata();
  let queueId: string | null = initialQueueId;
  for (let waits = 0; waits <= MAX_CAPACITY_WAITS; waits++) {
    const result = await runProvisioning(
      sessionId,
      workflowRunId,
      queueId,
      waits === 0,
      queueOnCapacity,
    );
    if (!("waiting" in result)) return result;
    queueId = result.queueId;
    if (waits === MAX_CAPACITY_WAITS)
      return expireCapacityWait(sessionId, workflowRunId, queueId);
    await sleep(CAPACITY_WAIT_INTERVAL);
  }
  // The bounded loop always returns on its last iteration.
  return { skipped: true, reason: "capacity-cancelled" };
}
