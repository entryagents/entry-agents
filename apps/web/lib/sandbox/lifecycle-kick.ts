import "server-only";

import { getHookByToken } from "workflow/api";
import { isDeepStrictEqual } from "node:util";
import { startSandboxLifecycle } from "@/lib/release-admission/start";
import { sandboxLifecycleWorkflow } from "@/app/workflows/sandbox-lifecycle";
import {
  claimSessionLifecycleRunId,
  clearSessionLifecycleRunIdIfOwned,
  type BoxdLifecycleClaimScope,
  getSessionById,
} from "@/lib/db/sessions";
import { SANDBOX_LIFECYCLE_STALE_RUN_GRACE_MS } from "./config";
import { getEntryAgentsResourceProfile } from "@/lib/deployment/resource-profile";
import { isKnownSandboxType } from "@entry-agents/sandbox/registry.js";
import {
  evaluateSandboxLifecycle,
  getLifecycleDueAtMs,
  type SandboxLifecycleReason,
} from "./lifecycle";
import { canOperateOnSandbox, isRetiredSandboxState } from "./utils";
import { isVerifiedDeleteEnabled } from "./verified-cleanup-core";

interface KickSandboxLifecycleInput {
  sessionId: string;
  reason: SandboxLifecycleReason;
  scheduleBackgroundWork?: (callback: () => Promise<void>) => void;
}

async function startLifecycleRun(
  sessionId: string,
  reason: SandboxLifecycleReason,
  runId: string,
  boxdScope?: BoxdLifecycleClaimScope,
) {
  const hook = boxdScope
    ? {
        token: runId,
        minRetention: "7d" as const,
        metadata: { version: 1, sessionId, reason, lease: runId, ...boxdScope },
      }
    : undefined;
  try {
    const profile = getEntryAgentsResourceProfile();
    const args: Parameters<typeof sandboxLifecycleWorkflow> = boxdScope
      ? [sessionId, reason, runId, profile, boxdScope]
      : [sessionId, reason, runId, profile];
    const run = await startSandboxLifecycle(
      sandboxLifecycleWorkflow,
      args,
      hook ? { hook } : undefined,
    );
    console.log(
      `[Lifecycle] Started workflow run ${run.runId} for session ${sessionId} (reason=${reason}, lease=${runId}).`,
    );
  } catch (error) {
    if (hook) {
      // A lost SDK acknowledgement is not a launch refusal. Preserve the
      // exact lease, and observe only its exact retained start hook. A
      // missing hook is not proof that the start cannot commit later.
      try {
        const retained = await getHookByToken(hook.token);
        if (
          retained.token === hook.token &&
          retained.runId &&
          isDeepStrictEqual(await retained.metadata, hook.metadata)
        ) {
          console.log(
            `[Lifecycle] Confirmed retained workflow start for session ${sessionId} (lease=${runId}).`,
          );
          return;
        }
      } catch {
        /* unresolved; never launch a second run or inline cleanup */
      }
      console.warn(
        `[Lifecycle] Boxd lifecycle start unconfirmed; lease retained for session ${sessionId}.`,
      );
      return;
    }
    console.error(
      `[Lifecycle] Failed to start workflow run for session ${sessionId}; using inline fallback:`,
      error,
    );
    if (!(await clearSessionLifecycleRunIdIfOwned(sessionId, runId))) return;
    const fallbackResult = await evaluateSandboxLifecycle(sessionId, reason);
    console.log(
      `[Lifecycle] Inline fallback completed for session ${sessionId} (reason=${reason}, action=${fallbackResult.action}${fallbackResult.reason ? `, detail=${fallbackResult.reason}` : ""}).`,
    );
  }
}

function createLifecycleRunId(boxd: boolean): string {
  return `${boxd ? "lifecycle-boxd-v2" : "lifecycle"}:${Date.now()}:${crypto.randomUUID()}`;
}

function shouldStartLifecycle(
  session: Awaited<ReturnType<typeof getSessionById>>,
): session is NonNullable<Awaited<ReturnType<typeof getSessionById>>> {
  if (!session) {
    return false;
  }
  if (session.status === "archived" || session.lifecycleState === "archived") {
    return false;
  }
  if (!session.sandboxState) {
    return false;
  }
  if (
    isRetiredSandboxState(session.sandboxState) ||
    !canOperateOnSandbox(session.sandboxState)
  ) {
    return false;
  }
  if (!isKnownSandboxType(session.sandboxState.type)) {
    return false;
  }
  if (session.lifecycleRunId) {
    return false;
  }

  return true;
}

function isLifecycleRunStale(
  session: NonNullable<Awaited<ReturnType<typeof getSessionById>>>,
): boolean {
  if (!session.lifecycleRunId) {
    return false;
  }
  // Boxd start outcome and an in-flight lease cannot be inferred from age.
  if (session.sandboxState?.type === "boxd") return false;
  if (session.lifecycleState !== "active") {
    return false;
  }

  const dueAtMs = getLifecycleDueAtMs(session);
  const overdueMs = Date.now() - dueAtMs;

  return overdueMs > SANDBOX_LIFECYCLE_STALE_RUN_GRACE_MS;
}

export async function runKickSandboxLifecycleWorkflow(input: {
  sessionId: string;
  reason: SandboxLifecycleReason;
}): Promise<void> {
  const session = await getSessionById(input.sessionId);
  if (!session) {
    return;
  }

  const state = session.sandboxState;
  // Retired provider references are evidence, not an age-clearable lease.
  if (isRetiredSandboxState(state)) return;
  let boxdScope: BoxdLifecycleClaimScope | undefined;
  if (state?.type === "boxd") {
    if (
      input.reason === "status-check-overdue" &&
      !isVerifiedDeleteEnabled(process.env, state.machineId)
    )
      return;
    if (!state.machineId || session.lifecycleState !== "active") return;
    boxdScope = {
      userId: session.userId,
      machineId: state.machineId,
      lifecycleVersion: session.lifecycleVersion,
    };
  }
  const sessionForStart = isLifecycleRunStale(session)
    ? { ...session, lifecycleRunId: null }
    : session;

  if (sessionForStart !== session) {
    if (
      !session.lifecycleRunId ||
      !(await clearSessionLifecycleRunIdIfOwned(
        input.sessionId,
        session.lifecycleRunId,
      ))
    )
      return;
  }

  if (!shouldStartLifecycle(sessionForStart)) {
    return;
  }

  const runId = createLifecycleRunId(Boolean(boxdScope));
  const claimed = await claimSessionLifecycleRunId(
    input.sessionId,
    runId,
    boxdScope,
  );
  if (!claimed) {
    return;
  }

  await startLifecycleRun(input.sessionId, input.reason, runId, boxdScope);
}

/** A terminal event may schedule one immediate shared-VM candidate only.
 * Existing workflow leases stay owned. An immediate candidate uses only an
 * empty alias slot; waking a sleeping owner needs a durable wake protocol.
 * The normal cleanup gate is not changed. */
export async function runKickSharedTerminalLifecycleWorkflow(
  input: import("./shared-terminal-lifecycle").SharedTerminalEvent,
  fallbackOtherPlans = false,
): Promise<void> {
  const {
    claimSharedTerminalLifecycleCandidate,
    createSharedTerminalLifecycleRunId,
  } = await import("./shared-terminal-lifecycle");
  const runId = createSharedTerminalLifecycleRunId();
  const candidate = await claimSharedTerminalLifecycleCandidate(input, runId);
  if (
    (candidate.status === "not-shared" && fallbackOtherPlans) ||
    candidate.status === "activity-newer"
  ) {
    await runKickSandboxLifecycleWorkflow({
      sessionId: input.sessionId,
      reason: "turn-finished",
    });
  } else if (candidate.status === "gate-disabled") {
    console.log(
      "[Lifecycle] Shared workspace cleanup gated; no immediate workflow started.",
    );
  } else if (candidate.status === "claimed") {
    await startLifecycleRun(
      candidate.sessionId,
      "shared-last-worker-finished",
      runId,
      candidate.scope,
    );
  }
}

export async function kickSandboxLifecycleWorkflow(
  input: KickSandboxLifecycleInput,
): Promise<void> {
  const run = () =>
    runKickSandboxLifecycleWorkflow({
      sessionId: input.sessionId,
      reason: input.reason,
    });

  if (input.scheduleBackgroundWork) {
    input.scheduleBackgroundWork(run);
    return;
  }

  await run();
}
