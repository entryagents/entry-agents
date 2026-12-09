import "server-only";

import { start, getRun } from "workflow/api";
import { sandboxProvisioningWorkflow } from "@/app/workflows/sandbox-provisioning";
import {
  clearSessionSandboxProvisioningRunIdIfOwned,
  claimSessionSandboxProvisioningRunId,
  getSessionById,
  updateSession,
} from "@/lib/db/sessions";
import { isSandboxActive } from "@/lib/sandbox/utils";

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
): Promise<KickSandboxProvisioningResult> {
  const session = await getSessionById(sessionId);
  if (!session) {
    return { status: "skipped" };
  }
  if (session.status === "archived") {
    return { status: "skipped" };
  }
  if (isSandboxActive(session.sandboxState)) {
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
    const cleared = await clearSessionSandboxProvisioningRunIdIfOwned(
      sessionId,
      session.sandboxProvisioningRunId,
    );
    if (!cleared) {
      const latest = await getSessionById(sessionId);
      if (!latest || latest.status === "archived") {
        return { status: "skipped" };
      }
      if (isSandboxActive(latest.sandboxState)) {
        return { status: "active" };
      }
      if (latest.sandboxProvisioningRunId) {
        return { status: "existing", runId: latest.sandboxProvisioningRunId };
      }
    }
  }

  const run = await start(sandboxProvisioningWorkflow, [sessionId]);
  const claimed = await claimSessionSandboxProvisioningRunId(
    sessionId,
    run.runId,
  );
  if (claimed) {
    await updateSession(sessionId, {
      lifecycleState: "provisioning",
      lifecycleError: null,
    });
    return { status: "started", runId: run.runId };
  }

  const latest = await getSessionById(sessionId);
  if (latest?.sandboxProvisioningRunId === run.runId) {
    await updateSession(sessionId, {
      lifecycleState: "provisioning",
      lifecycleError: null,
    });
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

  return { status: "skipped" };
}

export async function waitForSandboxProvisioningRun(runId: string) {
  const run = getRun(runId);
  return run.returnValue;
}

/**
 * Eagerly starts sandbox provisioning for a session at T=0ms (session creation
 * or chat message send) if the user is an admin or has remaining sandbox quota
 * (included hours or wallet balance for overflow).
 *
 * Non-blocking and safe to fire-and-forget alongside `start(runAgentWorkflow)`:
 * - Immediately returns if the sandbox is already active, archived, or migrating.
 * - Skips provisioning when `billingMode === "blocked"` (0 included hours and
 *   0 wallet balance) so zero-quota users stay on `virtual_bash` without
 *   spawning doomed provisioning workflows.
 */
export async function kickSandboxProvisioningIfEligible(
  sessionId: string,
  userId: string,
): Promise<KickSandboxProvisioningResult> {
  const session = await getSessionById(sessionId);
  if (!session || session.status === "archived") {
    return { status: "skipped" };
  }
  if (isSandboxActive(session.sandboxState)) {
    return { status: "active" };
  }
  if (session.lifecycleState === "migrating") {
    return { status: "skipped" };
  }

  try {
    const [
      { isUserAdmin },
      { getUserBillingState },
      { getPlanDefinition },
      { getUserSandboxUsageSummary },
    ] = await Promise.all([
      import("@/lib/db/users"),
      import("@/lib/billing/credit-ledger"),
      import("@/lib/billing/plans"),
      import("@/lib/billing/sandbox-overflow-ledger"),
    ]);

    const isAdmin = await isUserAdmin(userId).catch(() => false);
    if (!isAdmin) {
      const billingState = await getUserBillingState(userId, {
        isAdmin: false,
      }).catch(() => null);
      const plan = getPlanDefinition(billingState?.plan);
      const usage = await getUserSandboxUsageSummary({
        userId,
        planId: plan.id,
        isAdmin: false,
        billingCycleAnchor: billingState?.billingCycleAnchor,
      }).catch(() => null);
      if (usage?.billingMode === "blocked") {
        return { status: "skipped" };
      }
    }
  } catch {
    // Best-effort quota check; let provisioning.ts enforce authoritative gates.
  }

  return kickSandboxProvisioningWorkflow(sessionId);
}
