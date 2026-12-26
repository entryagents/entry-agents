import { getWorkflowMetadata } from "workflow";

async function runProvisioning(sessionId: string, runId: string) {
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
    { classifyProvisioningBlocker, getUnchangedProvisioningBlocker },
  ] = await Promise.all([
    import("@entry-agents/sandbox"),
    import("@/lib/db/sessions"),
    import("@/lib/sandbox/provisioning"),
    import("@/lib/sandbox/provisioning-blockers"),
  ]);

  const session = await getSessionById(sessionId);
  if (!session) {
    return { skipped: true, reason: "session-not-found" };
  }
  if (session.sandboxProvisioningRunId === null) {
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
      return { skipped: true, reason: "run-replaced" };
    }
  } else if (session.sandboxProvisioningRunId !== runId) {
    return { skipped: true, reason: "run-replaced" };
  }

  try {
    const result = await provisionSessionSandbox({ sessionId });
    await clearSessionSandboxProvisioningRunIdIfOwned(sessionId, runId);
    return {
      skipped: false,
      sandboxState: result.sandboxState,
    };
  } catch (error) {
    if (error instanceof SessionArchivedDuringProvisioningError) {
      await clearSessionSandboxProvisioningRunIdIfOwned(sessionId, runId);
      return { skipped: true, reason: "session-archived" };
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
      );
      if (!persisted) {
        await clearSessionSandboxProvisioningRunIdIfOwned(sessionId, runId);
      }
      // Capacity is temporary. End the current attempt, not the caller's
      // work or existing sandboxes; a later explicit kick may retry it.
      // This does NOT yet implement an automatic per-user FIFO.
      return {
        skipped: true,
        reason: persisted ? "capacity-unavailable" : "run-replaced",
      };
    }
    const blocker = classifyProvisioningBlocker(message);
    if (blocker) {
      const persisted = await failSessionSandboxProvisioningRunIfOwned(
        sessionId,
        runId,
        message,
      );
      // An archive can win while this run still owns the provisioning ID.
      // Release that ID without changing archived lifecycle; a successor's
      // claim is protected by the same compare-and-set.
      if (!persisted) {
        await clearSessionSandboxProvisioningRunIdIfOwned(sessionId, runId);
      }
      // Returning a terminal step result prevents Workflow SDK retries for
      // deterministic setup errors; consumers read the failed lifecycle.
      return persisted
        ? { skipped: true, reason: "blocked-setup", blocker }
        : { skipped: true, reason: "run-replaced" };
    }
    const persisted = await failSessionSandboxProvisioningRunIfOwned(
      sessionId,
      runId,
      message,
    );
    if (!persisted) {
      await clearSessionSandboxProvisioningRunIdIfOwned(sessionId, runId);
      return { skipped: true, reason: "run-replaced" };
    }
    // A genuine failure owned by this run still reaches Workflow's normal
    // retry policy; a stale failure cannot overwrite a successor's state.
    throw error;
  }
}

export async function sandboxProvisioningWorkflow(sessionId: string) {
  "use workflow";

  const { workflowRunId } = getWorkflowMetadata();
  return runProvisioning(sessionId, workflowRunId);
}
