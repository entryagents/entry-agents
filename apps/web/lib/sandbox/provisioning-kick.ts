import "server-only";

import { start, getRun } from "workflow/api";
import { sandboxProvisioningWorkflow } from "@/app/workflows/sandbox-provisioning";
import {
  clearSessionSandboxProvisioningRunIdIfOwned,
  claimSessionSandboxProvisioningRunId,
  getSessionById,
} from "@/lib/db/sessions";
import { isVerifiedDemandWorkspace } from "@/lib/sandbox/workspace-demand-gate";
import { getUnchangedProvisioningBlocker } from "./provisioning-blockers";

type KickSandboxProvisioningResult =
  | {
      status: "started" | "existing";
      runId: string;
    }
  | {
      status: "active" | "skipped";
      runId?: undefined;
    };

async function isRunStillLive(runId: string): Promise<boolean> {
  try {
    const run = getRun(runId);
    if (!(await run.exists)) {
      return false;
    }
    const status = await run.status;
    return status === "pending" || status === "running";
  } catch {
    return false;
  }
}

export async function kickSandboxProvisioningWorkflow(
  sessionId: string,
  initialQueueId?: string,
  queueOnCapacity = true,
): Promise<KickSandboxProvisioningResult> {
  let session = await getSessionById(sessionId);
  if (!session) {
    return { status: "skipped" };
  }
  if (
    session.status === "archived" ||
    session.lifecycleState === "hibernating"
  ) {
    return { status: "skipped" };
  }
  if (isVerifiedDemandWorkspace(session)) {
    return { status: "active" };
  }

  if (session.sandboxProvisioningRunId) {
    const live = await isRunStillLive(session.sandboxProvisioningRunId);
    if (live) {
      return {
        status: "existing",
        runId: session.sandboxProvisioningRunId,
      };
    }
    await clearSessionSandboxProvisioningRunIdIfOwned(
      sessionId,
      session.sandboxProvisioningRunId,
    );
    const latest = await getSessionById(sessionId);
    if (
      !latest ||
      latest.status === "archived" ||
      latest.lifecycleState === "hibernating"
    ) {
      return { status: "skipped" };
    }
    if (isVerifiedDemandWorkspace(latest)) {
      return { status: "active" };
    }
    if (latest.sandboxProvisioningRunId) {
      return { status: "existing", runId: latest.sandboxProvisioningRunId };
    }
    session = latest;
  }

  const userId = session.userId;
  const blocked = await getUnchangedProvisioningBlocker(session, async () => {
    const { getUserGitHubToken } = await import("@/lib/github/token");
    return Boolean(await getUserGitHubToken(userId));
  });
  if (blocked) return { status: "skipped" };

  const run = await start(sandboxProvisioningWorkflow, [
    sessionId,
    initialQueueId ?? null,
    queueOnCapacity,
  ]);
  const claimed = await claimSessionSandboxProvisioningRunId(
    sessionId,
    run.runId,
    session.updatedAt,
  );
  if (claimed) {
    return { status: "started", runId: run.runId };
  }

  const latest = await getSessionById(sessionId);
  if (latest?.sandboxProvisioningRunId === run.runId) {
    return { status: "started", runId: run.runId };
  }
  if (latest?.sandboxProvisioningRunId) {
    return { status: "existing", runId: latest.sandboxProvisioningRunId };
  }

  try {
    getRun(run.runId).cancel();
  } catch {
    // Best-effort cleanup for a duplicate run.
  }

  if (
    latest &&
    latest.status !== "archived" &&
    isVerifiedDemandWorkspace(latest)
  ) {
    return { status: "active" };
  }
  return { status: "skipped" };
}

export async function waitForSandboxProvisioningRun(runId: string) {
  const run = getRun(runId);
  return run.returnValue;
}
