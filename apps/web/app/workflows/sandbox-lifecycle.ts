import { sleep } from "workflow";
import {
  getLifecycleRunLimits,
  SANDBOX_LIFECYCLE_MIN_SLEEP_MS,
  SANDBOX_MIGRATION_MAX_ATTEMPTS,
} from "@/lib/sandbox/lifecycle-policy";
import { getMigrationRetryBackoffMs } from "@/lib/sandbox/migration-backoff";
import type {
  SandboxLifecycleEvaluationResult,
  SandboxLifecycleReason,
} from "@/lib/sandbox/lifecycle";
import type { SandboxMigrationResult } from "@/lib/sandbox/migration";
import {
  canOperateOnSandbox,
  isRetiredSandboxState,
} from "@/lib/sandbox/utils";
import type { EntryAgentsResourceProfile } from "@/lib/deployment/resource-profile";
import type { BoxdLifecycleClaimScope } from "@/lib/db/sessions";
// Dependency-free (registry-types.ts has no imports), so it is safe to
// import statically here just like canOperateOnSandbox -- see the note below.
import { isKnownSandboxType } from "@entry-agents/sandbox/registry.js";

// NOTE ON IMPORTS IN THIS FILE (fixed 2026-08-29): everything below
// that touches the database (getSessionById/updateSession,
// evaluateSandboxLifecycle, getLifecycleDueAtMs, performSandboxMigration)
// is loaded via dynamic import() *inside* the "use step" functions that
// use it, never as a top-level static import -- a static import of any
// module that transitively imports "@/lib/db/sessions" (which pulls in
// "postgres" via lib/db/client.ts) leaks Node.js-dependent code into
// this file's restricted "use workflow" bundle even when every actual
// call site is safely inside a step. This was a real, already-live
// latent bug (the getSessionById/updateSession top-level import here
// predates today) that a build cache hit had been silently masking;
// only surfaced once an unrelated change in this file forced a fresh
// build. `canOperateOnSandbox` and `getMigrationRetryBackoffMs` stay as
// static imports because their modules (lib/sandbox/utils.ts,
// lib/sandbox/migration-backoff.ts) are deliberately dependency-free.
// See docs/agents/lessons-learned.md 2026-08-29 entry, and the
// 2026-08-26 chat.ts entry for the same class of fix
// (checkIsRepeatFailureStep).

interface LifecycleWakeDecision {
  shouldContinue: boolean;
  wakeAtMs?: number;
  reason?: string;
}

async function claimLifecycleLease(
  sessionId: string,
  runId: string,
): Promise<boolean> {
  const { getSessionById, updateSession } = await import("@/lib/db/sessions");

  const current = await getSessionById(sessionId);
  if (!current) {
    return false;
  }

  // New Boxd starts are admitted by an exact preclaimed lease. A delayed
  // workflow must not acquire an empty slot after that owner was cleared.
  if (runId.startsWith("lifecycle-boxd-v2:"))
    return current.lifecycleRunId === runId;
  if (current.lifecycleRunId && current.lifecycleRunId !== runId) {
    return false;
  }

  if (current.lifecycleRunId !== runId) {
    await updateSession(sessionId, { lifecycleRunId: runId });
  }

  const verified = await getSessionById(sessionId);
  return verified?.lifecycleRunId === runId;
}

async function computeLifecycleWakeDecision(
  sessionId: string,
  runId: string,
  boxdScope?: BoxdLifecycleClaimScope,
): Promise<LifecycleWakeDecision> {
  "use step";

  const { getSessionById } = await import("@/lib/db/sessions");
  const { getLifecycleDueAtMs } = await import("@/lib/sandbox/lifecycle");

  const session = await getSessionById(sessionId);
  if (!session) {
    return { shouldContinue: false, reason: "session-not-found" };
  }
  if (session.status === "archived" || session.lifecycleState === "archived") {
    return { shouldContinue: false, reason: "session-archived" };
  }

  const state = session.sandboxState;
  if (
    runId.startsWith("lifecycle-boxd-v2:") &&
    (!boxdScope ||
      session.userId !== boxdScope.userId ||
      state?.type !== "boxd" ||
      state.machineId !== boxdScope.machineId ||
      session.lifecycleVersion < boxdScope.lifecycleVersion)
  )
    return { shouldContinue: false, reason: "workspace-replaced" };
  if (isRetiredSandboxState(state))
    return { shouldContinue: false, reason: "retired-workspace-retained" };
  if (!canOperateOnSandbox(state) || !isKnownSandboxType(state.type)) {
    return { shouldContinue: false, reason: "sandbox-not-operable" };
  }
  if (!(await claimLifecycleLease(sessionId, runId))) {
    return { shouldContinue: false, reason: "run-replaced" };
  }

  return {
    shouldContinue: true,
    wakeAtMs: getLifecycleDueAtMs(session),
  };
}

async function runLifecycleEvaluation(
  sessionId: string,
  reason: SandboxLifecycleReason,
): Promise<SandboxLifecycleEvaluationResult> {
  "use step";
  const { evaluateSandboxLifecycle } = await import("@/lib/sandbox/lifecycle");
  return evaluateSandboxLifecycle(sessionId, reason);
}

async function runBoxdLifecycleEvaluation(
  sessionId: string,
  reason: SandboxLifecycleReason,
  runId: string,
  boxdScope: BoxdLifecycleClaimScope,
): Promise<SandboxLifecycleEvaluationResult> {
  "use step";
  const { getSessionById } = await import("@/lib/db/sessions");
  const session = await getSessionById(sessionId);
  if (
    !session ||
    session.lifecycleRunId !== runId ||
    session.userId !== boxdScope.userId ||
    session.sandboxState?.type !== "boxd" ||
    session.sandboxState.machineId !== boxdScope.machineId ||
    session.lifecycleVersion < boxdScope.lifecycleVersion
  )
    return { action: "skipped", reason: "workspace-replaced" };
  const { evaluateSandboxLifecycle } = await import("@/lib/sandbox/lifecycle");
  return evaluateSandboxLifecycle(sessionId, reason, { ...boxdScope, runId });
}

async function runSandboxMigrationStep(
  sessionId: string,
  runId: string,
): Promise<SandboxMigrationResult> {
  "use step";
  const { performSandboxMigration } = await import("@/lib/sandbox/migration");
  return performSandboxMigration(sessionId, runId);
}

async function clearLifecycleRunIdIfOwned(
  sessionId: string,
  runId: string,
): Promise<void> {
  "use step";

  const { clearSessionLifecycleRunIdIfOwned } =
    await import("@/lib/db/sessions");
  await clearSessionLifecycleRunIdIfOwned(sessionId, runId);
}

async function deferBoxdLifecycleStep(
  sessionId: string,
  runId: string,
  boxdScope: BoxdLifecycleClaimScope,
): Promise<boolean> {
  "use step";

  const {
    getSessionById,
    getChatsBySessionId,
    deferBoxdLifecycleWhileStreamOwned,
  } = await import("@/lib/db/sessions");
  const { verifyRunState } = await import("@/lib/workflow-run-recovery");
  const session = await getSessionById(sessionId, { omitCachedDiff: true });
  if (
    !session ||
    session.lifecycleRunId !== runId ||
    session.userId !== boxdScope.userId ||
    session.lifecycleState !== "active" ||
    session.status === "archived" ||
    session.sandboxState?.type !== "boxd" ||
    session.sandboxState.machineId !== boxdScope.machineId ||
    session.lifecycleVersion < boxdScope.lifecycleVersion
  )
    return false;

  const active = await getChatsBySessionId(sessionId, {
    activeStreamsOnly: true,
  });
  for (const chat of active) {
    const streamId = chat.activeStreamId;
    if (!streamId || (await verifyRunState(streamId)) !== "alive") continue;
    return deferBoxdLifecycleWhileStreamOwned(
      sessionId,
      runId,
      { ...boxdScope, lifecycleVersion: session.lifecycleVersion },
      { chatId: chat.id, streamId },
    );
  }
  return false;
}

export async function sandboxLifecycleWorkflow(
  sessionId: string,
  reason: SandboxLifecycleReason,
  runId: string,
  profile?: EntryAgentsResourceProfile,
  boxdScope?: BoxdLifecycleClaimScope,
  lifecycleMode?: "locked-stream-v1" | "bounded-workspace-busy-v1",
) {
  "use workflow";
  const { maxIterations, maxDurationMs } = getLifecycleRunLimits(profile);
  const startedAtMs = Date.now();
  let iteration = 0;
  let busyCleanupAttempts = 0;

  while (true) {
    iteration++;
    if (iteration > maxIterations || Date.now() - startedAtMs > maxDurationMs) {
      await clearLifecycleRunIdIfOwned(sessionId, runId);
      return { skipped: true, reason: "max-lifecycle-duration-reached" };
    }
    const decision = boxdScope
      ? await computeLifecycleWakeDecision(sessionId, runId, boxdScope)
      : await computeLifecycleWakeDecision(sessionId, runId);
    if (!decision.shouldContinue || decision.wakeAtMs === undefined) {
      await clearLifecycleRunIdIfOwned(sessionId, runId);
      return { skipped: true, reason: decision.reason ?? "no-decision" };
    }

    const now = Date.now();
    const wakeAtMs = Math.max(
      decision.wakeAtMs,
      now + SANDBOX_LIFECYCLE_MIN_SLEEP_MS,
    );
    await sleep(new Date(wakeAtMs));

    const evaluation = boxdScope
      ? await runBoxdLifecycleEvaluation(sessionId, reason, runId, boxdScope)
      : await runLifecycleEvaluation(sessionId, reason);

    // A busy cleanup can be a transient autosave or other admitted writer.
    // New scoped runs retain their exact lease for a few bounded retries.
    // This is only another evaluation through the existing gate, never a
    // direct provider or deletion dispatch. Older durable inputs replay the
    // original branch unchanged.
    if (
      boxdScope &&
      runId.startsWith("lifecycle-boxd-v2:") &&
      lifecycleMode === "bounded-workspace-busy-v1" &&
      evaluation.action === "skipped" &&
      evaluation.reason === "workspace-busy"
    ) {
      busyCleanupAttempts++;
      if (busyCleanupAttempts >= 5) {
        await clearLifecycleRunIdIfOwned(sessionId, runId);
        return { skipped: true, reason: "workspace-busy-retry-limit" };
      }
      const delayMs = Math.min(
        30_000 * 2 ** (busyCleanupAttempts - 1),
        120_000,
      );
      await sleep(new Date(Date.now() + delayMs));
      continue;
    }
    busyCleanupAttempts = 0;

    if (evaluation.action === "migration-needed") {
      const migrationResult = await runSandboxMigrationStep(sessionId, runId);

      // Fixed 2026-08-29: a failed migration used to just fall through
      // to the same MIN_SLEEP (5s) tick as a normal recheck -- an
      // expensive pack+create+restore sequence hot-retrying every 5
      // seconds forever with no backoff and no limit whenever it kept
      // failing. Now: back off exponentially, and give up after
      // SANDBOX_MIGRATION_MAX_ATTEMPTS so a persistently broken
      // migration can't hammer Vercel's sandbox APIs or burn workflow
      // steps indefinitely -- the sandbox will have hit its real hard
      // cap by then anyway, and the session is left in the existing
      // "failed" lifecycle state (surfaced in the UI) instead.
      if (migrationResult.action === "failed") {
        const failureCount = migrationResult.failureCount ?? 1;
        if (failureCount >= SANDBOX_MIGRATION_MAX_ATTEMPTS) {
          await clearLifecycleRunIdIfOwned(sessionId, runId);
          return { skipped: false, evaluation: migrationResult };
        }
        await sleep(
          new Date(Date.now() + getMigrationRetryBackoffMs(failureCount)),
        );
      }

      // On success the session now has a brand-new sandboxExpiresAt
      // far in the future; on failure (below the retry cap) the
      // near-expiry condition just gets re-evaluated after the backoff
      // sleep above.
      continue;
    }

    if (
      evaluation.action === "skipped" &&
      evaluation.reason === "active-workflow"
    ) {
      if (boxdScope && lifecycleMode === "locked-stream-v1") {
        if (await deferBoxdLifecycleStep(sessionId, runId, boxdScope))
          return { skipped: true, reason: "active-workflow-deferred" };

        // A completed, replaced, or uncertain witness cannot justify clearing
        // the lifecycle owner. Re-read the durable owner and due time next.
        await sleep(new Date(Date.now() + 30_000));
        continue;
      }
      // The session has an active stream in flight right now.
      // Instead of sleep-polling and burning Vercel Hobby plan execution invocations,
      // exit cleanly and clear the lease. The chat workflow kicks a fresh lifecycle
      // run as soon as the turn finishes.
      await clearLifecycleRunIdIfOwned(sessionId, runId);
      return { skipped: true, reason: "active-workflow-deferred" };
    }

    if (
      evaluation.action === "skipped" &&
      (evaluation.reason === "not-due-yet" ||
        evaluation.reason === "snapshot-already-in-progress")
    ) {
      continue;
    }

    await clearLifecycleRunIdIfOwned(sessionId, runId);
    return { skipped: false, evaluation };
  }
}
