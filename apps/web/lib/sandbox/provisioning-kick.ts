import "server-only";

import { getRun } from "workflow/api";
import { startSandboxProvisioning } from "@/lib/release-admission/start";
import { sandboxProvisioningWorkflow } from "@/app/workflows/sandbox-provisioning";
import {
  claimSessionSandboxProvisioningRunId,
  getSessionById,
} from "@/lib/db/sessions";
import { hasPersonalWorkspaceMarker } from "@entry-agents/sandbox/state.js";
import { isVerifiedDemandWorkspace } from "@/lib/sandbox/workspace-demand-gate";
import { getUnchangedProvisioningBlocker } from "./provisioning-blockers";
import { observeProvisioningRun } from "./provisioning-run-recovery";

type KickSandboxProvisioningResult =
  | {
      status: "started" | "existing";
      runId: string;
    }
  | {
      status: "active" | "skipped";
      runId?: undefined;
      reason?: "provisioning-status-unknown" | "provisioning-recovery-required";
    };

export async function kickSandboxProvisioningWorkflow(
  sessionId: string,
  initialQueueId?: string,
  queueOnCapacity = true,
  checkCancelled?: () => void,
): Promise<KickSandboxProvisioningResult> {
  checkCancelled?.();
  const session = await getSessionById(sessionId);
  checkCancelled?.();
  if (!session) {
    return { status: "skipped" };
  }
  if (
    session.status === "archived" ||
    session.lifecycleState === "hibernating"
  ) {
    return { status: "skipped" };
  }
  if (hasPersonalWorkspaceMarker(session.sandboxState))
    return { status: "skipped", reason: "provisioning-recovery-required" };
  if (isVerifiedDemandWorkspace(session)) {
    return { status: "active" };
  }

  if (session.sandboxProvisioningRunId) {
    const observed = await observeProvisioningRun(
      session.sandboxProvisioningRunId,
    );
    checkCancelled?.();
    if (observed === "live") {
      return { status: "existing", runId: session.sandboxProvisioningRunId };
    }
    // The worker may have published or another operation changed ownership
    // while the status read was in flight. Prefer verified active state, but
    // never let a changed row authorize a new allocation on this call.
    const latest = await getSessionById(sessionId);
    checkCancelled?.();
    if (
      !latest ||
      latest.userId !== session.userId ||
      latest.status === "archived"
    )
      return { status: "skipped" };
    if (isVerifiedDemandWorkspace(latest)) return { status: "active" };
    if (latest.sandboxProvisioningRunId !== session.sandboxProvisioningRunId)
      return { status: "skipped", reason: "provisioning-status-unknown" };
    return {
      status: "skipped",
      reason:
        observed === "terminal"
          ? "provisioning-recovery-required"
          : "provisioning-status-unknown",
    };
  }

  const userId = session.userId;
  const blocked = await getUnchangedProvisioningBlocker(session, async () => {
    checkCancelled?.();
    const { getUserGitHubToken } = await import("@/lib/github/token");
    checkCancelled?.();
    const token = await getUserGitHubToken(userId);
    checkCancelled?.();
    return Boolean(token);
  });
  checkCancelled?.();
  if (blocked) return { status: "skipped" };

  const run = await startSandboxProvisioning(sandboxProvisioningWorkflow, [
    sessionId,
    initialQueueId ?? null,
    queueOnCapacity,
  ]);
  // The start was already invoked. Finish ownership reconciliation even if
  // the requesting chat was cancelled while it was being dispatched. An
  // unclaimed run can already be executing; do not orphan it by throwing
  // before claim or cancel another operation's retained claim.
  const settled = (result: KickSandboxProvisioningResult) => {
    checkCancelled?.();
    return result;
  };
  const claimed = await claimSessionSandboxProvisioningRunId(
    sessionId,
    run.runId,
    session.updatedAt,
  );
  if (claimed) {
    return settled({ status: "started", runId: run.runId });
  }

  const latest = await getSessionById(sessionId);
  if (latest?.sandboxProvisioningRunId === run.runId) {
    return settled({ status: "started", runId: run.runId });
  }
  if (latest?.sandboxProvisioningRunId) {
    return settled({
      status: "existing",
      runId: latest.sandboxProvisioningRunId,
    });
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
    return settled({ status: "active" });
  }
  return settled({ status: "skipped" });
}

export async function waitForSandboxProvisioningRun(runId: string) {
  const run = getRun(runId);
  return run.returnValue;
}
