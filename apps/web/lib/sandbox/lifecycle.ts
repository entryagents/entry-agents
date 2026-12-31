import "server-only";

import {
  connectSandbox,
  getSandboxProvider,
  isKnownSandboxType,
  type SandboxState,
} from "@entry-agents/sandbox";
import {
  getChatsBySessionId,
  getSessionById,
  updateSession,
  type BoxdLifecycleClaimScope,
} from "@/lib/db/sessions";
import {
  SANDBOX_INACTIVITY_TIMEOUT_MS,
  SANDBOX_MIGRATION_LEAD_MS,
} from "./config";
import {
  canOperateOnSandbox,
  clearSandboxState,
  getModalVolumeName,
  isRetiredSandboxState,
} from "./utils";

export type SandboxLifecycleState =
  | "provisioning"
  | "active"
  | "hibernating"
  | "hibernated"
  | "restoring"
  | "migrating"
  | "archived"
  | "failed";

export type SandboxLifecycleReason =
  | "sandbox-created"
  | "timeout-extended"
  | "snapshot-restored"
  | "reconnect"
  | "turn-finished"
  | "shared-last-worker-finished"
  | "manual-stop"
  | "status-check-overdue";

export interface SandboxLifecycleEvaluationResult {
  action: "skipped" | "hibernated" | "migration-needed" | "failed";
  reason?: string;
}

interface LifecycleTimingSource {
  hibernateAfter: Date | null;
  lastActivityAt: Date | null;
  sandboxExpiresAt: Date | null;
  updatedAt: Date;
}

type LifecycleUpdate = Parameters<typeof updateSession>[1];

export function getNextLifecycleVersion(
  currentVersion: number | null | undefined,
): number {
  return (currentVersion ?? 0) + 1;
}

export function getSandboxExpiresAtMs(
  sandboxState: SandboxState | null | undefined,
): number | undefined {
  if (!sandboxState || !("expiresAt" in sandboxState)) {
    return undefined;
  }
  return typeof sandboxState.expiresAt === "number"
    ? sandboxState.expiresAt
    : undefined;
}

/**
 * True once a session's sandbox is close enough to its hard
 * session-duration cap that the lifecycle workflow should proactively
 * migrate it to a fresh sandbox rather than just skip evaluation --
 * unlike the inactivity-hibernate path, doing nothing here guarantees a
 * hard kill instead, so an active stream must trigger a migration
 * instead of a no-op "active-workflow" skip. See
 * lib/sandbox/migration.ts (performSandboxMigration).
 */
export function isSandboxMigrationDue(
  sandboxState: SandboxState | null | undefined,
): boolean {
  if (!sandboxState) {
    return false;
  }

  // Capability-gated, not vendor-gated: only providers whose filesystem is
  // destroyed by a stop need the pack/restore migration dance. Modal keeps
  // the workspace on a Volume that outlives the sandbox, so reconnecting
  // remounts the same bytes and migration would be pure churn (and would
  // needlessly drop running work).
  //
  // With no provider reporting `workspaceMigration` this constant-returns
  // false, which is what let the agent's `migrate` action be pruned.
  const provider = getSandboxProvider(String(sandboxState.type));
  if (!provider || !provider.capabilities.workspaceMigration) {
    return false;
  }

  const expiresAtMs = getSandboxExpiresAtMs(sandboxState);
  if (expiresAtMs === undefined) {
    return false;
  }
  return Date.now() >= expiresAtMs - SANDBOX_MIGRATION_LEAD_MS;
}

export function getSandboxExpiresAtDate(
  sandboxState: SandboxState | null | undefined,
): Date | null {
  const expiresAtMs = getSandboxExpiresAtMs(sandboxState);
  return expiresAtMs === undefined ? null : new Date(expiresAtMs);
}

export function buildLifecycleActivityUpdate(
  activityAt: Date = new Date(),
  lifecycleState: Extract<
    SandboxLifecycleState,
    "active" | "restoring"
  > = "active",
  inactivityTimeoutMs: number = SANDBOX_INACTIVITY_TIMEOUT_MS,
): Pick<
  LifecycleUpdate,
  "lifecycleState" | "lifecycleError" | "lastActivityAt" | "hibernateAfter"
> {
  return {
    lifecycleState,
    lifecycleError: null,
    lastActivityAt: activityAt,
    hibernateAfter: new Date(activityAt.getTime() + inactivityTimeoutMs),
  };
}

export function buildActiveLifecycleUpdate(
  sandboxState: SandboxState | null | undefined,
  options?: {
    activityAt?: Date;
    lifecycleState?: Extract<SandboxLifecycleState, "active" | "restoring">;
    inactivityTimeoutMs?: number;
  },
): LifecycleUpdate {
  const activityAt = options?.activityAt ?? new Date();

  return {
    ...buildLifecycleActivityUpdate(
      activityAt,
      options?.lifecycleState ?? "active",
      options?.inactivityTimeoutMs,
    ),
    sandboxExpiresAt: getSandboxExpiresAtDate(sandboxState),
  };
}

/**
 * Hibernation patch. Deliberately does NOT touch `lifecycleError`: the
 * evaluator read the session before several awaits, so writing any value here
 * (even a re-spread of the earlier read) can clobber a failure reason written
 * concurrently by the reconcile path. Whoever owns the error clears it.
 */
export function buildHibernatedLifecycleUpdate(): Omit<
  LifecycleUpdate,
  "lifecycleError"
> {
  return {
    lifecycleState: "hibernated",
    sandboxExpiresAt: null,
    hibernateAfter: null,
    lifecycleRunId: null,
  };
}

function getInactivityDueAtMs(source: LifecycleTimingSource): number {
  if (source.hibernateAfter) {
    return source.hibernateAfter.getTime();
  }

  const lastActivityMs =
    source.lastActivityAt?.getTime() ?? source.updatedAt.getTime();
  return lastActivityMs + SANDBOX_INACTIVITY_TIMEOUT_MS;
}

function getExpiryDueAtMs(source: LifecycleTimingSource): number | null {
  if (!source.sandboxExpiresAt) {
    return null;
  }
  // Uses the migration lead time (minutes), not the 10s
  // SANDBOX_EXPIRES_BUFFER_MS used elsewhere to mean "basically already
  // expired" -- this value only controls when the lifecycle workflow
  // wakes up to *evaluate*, and it needs enough runway before the hard
  // cap to actually pack+restore a migration if a stream is active.
  return source.sandboxExpiresAt.getTime() - SANDBOX_MIGRATION_LEAD_MS;
}

// Changed 2026-08-28: previously took the MIN of this and the real
// hard-cap-based `expiryDueAtMs`, which meant an idle sandbox got
// proactively hibernated (and, since sandboxes are non-persistent,
// permanently lost -- Vercel's own docs confirm non-persistent
// sandboxes "cannot be resumed") up to
// `SANDBOX_INACTIVITY_TIMEOUT_MS - SANDBOX_MIGRATION_LEAD_MS` (~25 min
// on Hobby's 45-min cap) *before* Vercel would have force-stopped it
// anyway. Owner explicitly asked: don't stop a sandbox until it
// genuinely has to. Now the real expiry governs whenever it's known --
// an idle sandbox keeps running (and being billed for idle compute)
// until shortly before its actual hard cap, active or not, instead of
// being cut short by a separate, earlier idle timer. Trade-off accepted
// per owner: this costs more idle compute time than the old 30-min
// cutoff, in exchange for never discarding work earlier than Vercel
// itself would force. `getInactivityDueAtMs`/`hibernateAfter` remain as
// a fallback only for the rare case a session has no tracked
// `sandboxExpiresAt` yet (e.g. mid-provisioning), so the lifecycle
// workflow never sleeps forever.
/**
 * Determines when the lifecycle workflow must evaluate this session.
 * Pauses / hibernates after 20 minutes of inactivity if no agent is running,
 * or earlier if the sandbox reaches its migration/expiry limit.
 */
export function getLifecycleDueAtMs(source: LifecycleTimingSource): number {
  const inactivityDueAtMs = getInactivityDueAtMs(source);
  const expiryDueAtMs = getExpiryDueAtMs(source);
  if (expiryDueAtMs !== null) {
    return Math.min(inactivityDueAtMs, expiryDueAtMs);
  }
  return inactivityDueAtMs;
}

async function hasActiveStreamForSession(sessionId: string): Promise<boolean> {
  const chatsInSession = await getChatsBySessionId(sessionId, {
    activeStreamsOnly: true,
  });
  const activeChats = chatsInSession.filter(
    (chat) => chat.activeStreamId !== null,
  );
  if (activeChats.length === 0) {
    return false;
  }

  const { verifyRunState } = await import("@/lib/workflow-run-recovery");
  const { compareAndSetChatActiveStreamId } = await import("@/lib/db/sessions");

  let anyAlive = false;
  for (const chat of activeChats) {
    if (!chat.activeStreamId) continue;
    const outcome = await verifyRunState(chat.activeStreamId);
    if (outcome === "alive") {
      anyAlive = true;
    } else if (outcome === "gone") {
      await compareAndSetChatActiveStreamId(chat.id, chat.activeStreamId, null);
    } else {
      anyAlive = true;
    }
  }

  return anyAlive;
}

async function restoreActiveLifecycleState(
  sessionId: string,
  sandboxState: SandboxState,
): Promise<void> {
  await updateSession(sessionId, {
    lifecycleState: "active",
    lifecycleError: null,
    sandboxExpiresAt: getSandboxExpiresAtDate(sandboxState),
  });
}

/**
 * One-shot lifecycle evaluator for workflow orchestration.
 *
 * This performs a single evaluation pass and exits.
 * The durable workflow loops and calls this when it wakes.
 */
export async function evaluateSandboxLifecycle(
  sessionId: string,
  reason: SandboxLifecycleReason,
  expectedBoxd?: BoxdLifecycleClaimScope & { runId: string },
): Promise<SandboxLifecycleEvaluationResult> {
  const session = await getSessionById(sessionId);
  if (!session) {
    return { action: "skipped", reason: "session-not-found" };
  }

  if (session.status === "archived" || session.lifecycleState === "archived") {
    return { action: "skipped", reason: "session-archived" };
  }

  const sandboxState = session.sandboxState;
  // The durable workflow's earlier read is not a fence. Validate its exact
  // scope again against the evaluator's independently fetched session before
  // billing, provider selection or cleanup, never retarget a replacement.
  if (
    expectedBoxd &&
    (session.userId !== expectedBoxd.userId ||
      session.lifecycleRunId !== expectedBoxd.runId ||
      session.lifecycleState !== "active" ||
      sandboxState?.type !== "boxd" ||
      sandboxState.machineId !== expectedBoxd.machineId ||
      session.lifecycleVersion < expectedBoxd.lifecycleVersion)
  )
    return { action: "skipped", reason: "workspace-replaced" };
  if (isRetiredSandboxState(sandboxState))
    return { action: "skipped", reason: "retired-workspace-retained" };
  if (!canOperateOnSandbox(sandboxState)) {
    return { action: "skipped", reason: "sandbox-not-operable" };
  }
  if (!isKnownSandboxType(sandboxState.type)) {
    return { action: "skipped", reason: "unsupported-sandbox-type" };
  }

  // Last-worker requests are candidates only. Recheck exact group membership,
  // durable consumer state and current plan before bypassing inactivity timing.
  const sharedTerminalDue = reason === "shared-last-worker-finished";
  if (sharedTerminalDue) {
    if (
      !expectedBoxd ||
      !expectedBoxd.sharedTerminalActivity ||
      !(await (
        await import("./shared-terminal-lifecycle")
      ).isSharedTerminalLifecycleCandidateCurrent(
        sessionId,
        expectedBoxd.runId,
        expectedBoxd,
      ))
    )
      return { action: "skipped", reason: "shared-terminal-candidate-stale" };
  }
  const nowMs = Date.now();
  const dueAtMs = getLifecycleDueAtMs(session);

  // Evaluate tiered aggressive auto-destroy (primary vs secondary VM slots)
  // and incremental sandbox overflow metering when userId is present.
  let tieredIdleDue = false;
  let zeroBalanceHardStop = false;
  let overflowReconcileContext: {
    userId: string;
    planId: string;
    isAdmin: boolean;
    priorWeightedSecondsInCycle: number;
    elapsedSeconds: number;
    vcpus?: number | null;
  } | null = null;

  if (session.userId) {
    try {
      const [
        { getUserBillingState },
        { isUserAdmin },
        { getSandboxPolicyConfig },
        { evaluateTieredIdleDestroy },
        { getUserSandboxUsageSummary },
        { getSandboxRuntimeHandle },
        sessionsModule,
      ] = await Promise.all([
        import("@/lib/billing/credit-ledger"),
        import("@/lib/db/users"),
        import("@/lib/billing/sandbox-policy-store"),
        import("@/lib/billing/sandbox-metering"),
        import("@/lib/billing/sandbox-overflow-ledger"),
        import("@/lib/billing/sandbox-limits"),
        import("@/lib/db/sessions"),
      ]);

      const [billing, isAdmin, policyConfig] = await Promise.all([
        getUserBillingState(session.userId),
        isUserAdmin(session.userId),
        getSandboxPolicyConfig(),
      ]);

      const billingPlan = billing?.plan ?? "free";
      const usageSummary = await getUserSandboxUsageSummary({
        userId: session.userId,
        planId: billingPlan,
        isAdmin,
        billingCycleAnchor: billing?.billingCycleAnchor ?? null,
      });

      const lastActivityMs =
        session.lastActivityAt?.getTime() ??
        session.updatedAt?.getTime() ??
        nowMs;
      const elapsedSeconds = Math.max(
        0,
        Math.min(24 * 3600, Math.round((nowMs - lastActivityMs) / 1000)),
      );
      const vcpus =
        "vcpus" in sandboxState && typeof sandboxState.vcpus === "number"
          ? sandboxState.vcpus
          : 1;

      overflowReconcileContext = {
        userId: session.userId,
        planId: billingPlan,
        isAdmin,
        priorWeightedSecondsInCycle: usageSummary.usedWeightedSeconds,
        elapsedSeconds,
        vcpus,
      };

      if (usageSummary.billingMode === "blocked" && !isAdmin) {
        zeroBalanceHardStop = true;
      }

      if (typeof sessionsModule.getSessionsByUserId === "function") {
        const userSessions = await sessionsModule.getSessionsByUserId(
          session.userId,
        );
        const byHandle = new Map<
          string,
          {
            handle: string;
            sessionIds: string[];
            lastActivityAtMs: number;
            isBusy: boolean;
          }
        >();
        for (const s of userSessions) {
          if (
            isRetiredSandboxState(s.sandboxState) ||
            !canOperateOnSandbox(s.sandboxState)
          )
            continue;
          const handle = getSandboxRuntimeHandle(s.sandboxState) ?? s.id;
          const activityMs =
            s.lastActivityAt?.getTime() ?? s.updatedAt?.getTime() ?? 0;
          const existing = byHandle.get(handle);
          if (existing) {
            existing.sessionIds.push(s.id);
            existing.lastActivityAtMs = Math.max(
              existing.lastActivityAtMs,
              activityMs,
            );
          } else {
            byHandle.set(handle, {
              handle,
              sessionIds: [s.id],
              lastActivityAtMs: activityMs,
              isBusy: false,
            });
          }
        }

        const currentHandle =
          getSandboxRuntimeHandle(sandboxState) ?? session.id;
        const evals = evaluateTieredIdleDestroy({
          planId: billingPlan,
          isAdmin,
          leases: Array.from(byHandle.values()),
          nowMs,
          config: policyConfig,
        });
        const currentEval = evals.find((e) => e.handle === currentHandle);
        if (currentEval?.shouldDestroy) {
          tieredIdleDue = true;
        }
      }
    } catch (meteringErr) {
      console.warn(
        `[Lifecycle] Tiered idle/metering check skipped for session ${sessionId}:`,
        meteringErr,
      );
    }
  }

  if (
    !sharedTerminalDue &&
    nowMs < dueAtMs &&
    !tieredIdleDue &&
    !zeroBalanceHardStop
  ) {
    return { action: "skipped", reason: "not-due-yet" };
  }

  // Non-persistent Vercel sandboxes cannot be resumed after stop(). Once
  // the hard sandbox lifetime is close enough to require lifecycle action,
  // migration must happen regardless of whether the session currently has
  // an active stream. Hibernating here would destroy an idle user's
  // workspace with no way to reconstruct it.
  //
  // The migration step is deliberately outside this module to keep the
  // lifecycle evaluator dependency-light and avoid a circular import.
  if (isSandboxMigrationDue(sandboxState)) {
    return { action: "migration-needed" };
  }

  if (!zeroBalanceHardStop && (await hasActiveStreamForSession(sessionId))) {
    return { action: "skipped", reason: "active-workflow" };
  }

  try {
    let savedSnapshotUrl: string | null = session.snapshotUrl ?? null;
    let savedSnapshotCreatedAt: Date | null = session.snapshotCreatedAt ?? null;
    if (sandboxState.type === "boxd") {
      const { cleanupBoxdWorkspace } = await import("./verified-boxd-cleanup");
      if (
        !(await cleanupBoxdWorkspace(sessionId, {
          expectedMachineId: sandboxState.machineId,
          ...(expectedBoxd
            ? {
                expectedLifecycle: {
                  userId: expectedBoxd.userId,
                  runId: expectedBoxd.runId,
                  lifecycleVersion: session.lifecycleVersion,
                  ...(sharedTerminalDue && expectedBoxd.sharedTerminalActivity
                    ? {
                        sharedTerminalActivity:
                          expectedBoxd.sharedTerminalActivity,
                      }
                    : {}),
                },
              }
            : {}),
        }))
      )
        return { action: "skipped", reason: "workspace-busy" };
    } else {
      await updateSession(sessionId, {
        lifecycleState: "hibernating",
        lifecycleError: null,
      });

      const sandbox = await connectSandbox(sandboxState);

      if (await hasActiveStreamForSession(sessionId)) {
        await restoreActiveLifecycleState(sessionId, sandboxState);
        return { action: "skipped", reason: "active-workflow" };
      }

      const refreshedSession = await getSessionById(sessionId);
      if (
        refreshedSession?.sandboxState &&
        canOperateOnSandbox(refreshedSession.sandboxState)
      ) {
        const lifecycleTimingChanged =
          refreshedSession.lastActivityAt?.getTime() !==
            session.lastActivityAt?.getTime() ||
          refreshedSession.hibernateAfter?.getTime() !==
            session.hibernateAfter?.getTime() ||
          refreshedSession.sandboxExpiresAt?.getTime() !==
            session.sandboxExpiresAt?.getTime();

        if (
          lifecycleTimingChanged &&
          Date.now() < getLifecycleDueAtMs(refreshedSession)
        ) {
          await restoreActiveLifecycleState(
            sessionId,
            refreshedSession.sandboxState,
          );
          return { action: "skipped", reason: "not-due-yet" };
        }
      }

      let r2ArchiveSucceeded = false;
      try {
        const { saveSandboxWorkspaceToR2 } = await import("./r2-sandbox-io");
        const archived = await saveSandboxWorkspaceToR2({
          sandbox,
          userId: session.userId,
          sessionId,
          projectId: session.projectId,
        });
        if (archived?.snapshotUrl) {
          savedSnapshotUrl = archived.snapshotUrl;
          savedSnapshotCreatedAt = new Date();
          r2ArchiveSucceeded = true;
        }
      } catch (r2Err) {
        console.warn(
          `[Lifecycle] R2 workspace backup before hibernation failed for session ${sessionId}:`,
          r2Err,
        );
      }

      // Safety net: if R2 backup failed (e.g. R2 403/outage or oversized archive),
      // fall back to a native Boxd snapshot before destroying the VM so user files
      // are never silently wiped.
      if (!r2ArchiveSucceeded && typeof sandbox.snapshot === "function") {
        try {
          const nativeSnap = await sandbox.snapshot();
          if (nativeSnap?.snapshotId) {
            savedSnapshotUrl = nativeSnap.snapshotId;
            savedSnapshotCreatedAt = new Date();
          }
        } catch (snapErr) {
          console.warn(
            `[Lifecycle] Native Boxd snapshot fallback also failed for session ${sessionId}:`,
            snapErr,
          );
        }
      }

      if (typeof sandbox.destroy === "function") {
        await sandbox.destroy();
      } else {
        await sandbox.stop();
      }
    }

    if (
      overflowReconcileContext &&
      overflowReconcileContext.elapsedSeconds > 0
    ) {
      try {
        const { reconcileSandboxOverflowCharge } =
          await import("@/lib/billing/sandbox-overflow-ledger");
        await reconcileSandboxOverflowCharge({
          userId: overflowReconcileContext.userId,
          sessionId,
          planId: overflowReconcileContext.planId,
          isAdmin: overflowReconcileContext.isAdmin,
          elapsedSeconds: overflowReconcileContext.elapsedSeconds,
          priorWeightedSecondsInCycle:
            overflowReconcileContext.priorWeightedSecondsInCycle,
          vcpus: overflowReconcileContext.vcpus,
        });
      } catch (reconcileErr) {
        console.warn(
          `[Lifecycle] Overflow reconciliation failed for session ${sessionId}:`,
          reconcileErr,
        );
      }
    }

    const clearedState = clearSandboxState(sandboxState);
    // No lifecycleError in this patch: writing a value read before several
    // awaits would race the reconcile path that records the real failure.
    if (sandboxState.type !== "boxd")
      await updateSession(sessionId, {
        snapshotUrl: savedSnapshotUrl,
        snapshotCreatedAt: savedSnapshotCreatedAt,
        sandboxState: clearedState,
        ...buildHibernatedLifecycleUpdate(),
      });

    // Anti-waste backend guarantees on idle destroy/stop:
    // 1. Session Boost auto-revert: if project is in `session_boost` mode and on
    //    `2x8` or `4x16`, revert back to `1x4` when the VM sleeps/destroys.
    // 2. Auto-step-down on overflow: if user has `autoStepDownOnOverflow` enabled
    //    and included weighted seconds are exhausted, step `2x8`/`4x16` down to `1x4`.
    if (session.projectId) {
      try {
        const [{ and, eq, ne }, { db }, { projects, users }] =
          await Promise.all([
            import("drizzle-orm"),
            import("@/lib/db/client"),
            import("@/lib/db/schema"),
          ]);
        const [[proj], [userRow]] = await Promise.all([
          db
            .select({
              sandboxSize: projects.sandboxSize,
              sandboxSizeMode: projects.sandboxSizeMode,
            })
            .from(projects)
            .where(eq(projects.id, session.projectId))
            .limit(1),
          db
            .select({ autoStepDownOnOverflow: users.autoStepDownOnOverflow })
            .from(users)
            .where(eq(users.id, session.userId))
            .limit(1),
        ]);

        const isHeavy = proj && proj.sandboxSize !== "1x4";
        const shouldRevertBoost =
          isHeavy && proj.sandboxSizeMode === "session_boost";
        const shouldStepDownOverflow =
          isHeavy &&
          userRow?.autoStepDownOnOverflow !== false &&
          zeroBalanceHardStop;

        if (shouldRevertBoost || shouldStepDownOverflow) {
          await db
            .update(projects)
            .set({
              sandboxSize: "1x4",
              sandboxTier: "standard",
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(projects.id, session.projectId),
                ne(projects.sandboxSize, "1x4"),
              ),
            );
        }
      } catch (revertErr) {
        console.warn(
          `[Lifecycle] Best-effort Session Boost auto-revert failed for project ${session.projectId}:`,
          revertErr,
        );
      }
    }

    console.log(
      `[Lifecycle] Hibernated sandbox for session ${sessionId} (reason=${reason}, snapshot=${savedSnapshotUrl ?? "none"}, volume=${getModalVolumeName(clearedState) ?? "none"}).`,
    );
    return { action: "hibernated" };
  } catch (error) {
    if (sandboxState.type === "boxd") {
      const { VerifiedDeleteDisabledError } =
        await import("./verified-cleanup-core");
      if (error instanceof VerifiedDeleteDisabledError)
        return { action: "skipped", reason: "verified-delete-disabled" };
    }
    const message = error instanceof Error ? error.message : String(error);
    if (sandboxState.type !== "boxd")
      await updateSession(sessionId, {
        lifecycleState: "failed",
        lifecycleRunId: null,
        lifecycleError: message,
      });
    console.error(
      `[Lifecycle] Failed to evaluate sandbox lifecycle for session ${sessionId}:`,
      error,
    );
    return { action: "failed", reason: message };
  }
}
