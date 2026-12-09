import type { SandboxState } from "@entry-agents/sandbox";
import { getPlanDefinition } from "./plans";

export const FREE_USER_MAX_SANDBOXES = 1;
export const FREE_USER_SANDBOX_INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000;
export const STARTER_SANDBOX_VCPUS = 1;
export const HIGH_SUBSCRIBER_SANDBOX_VCPUS = 2;
export const BUILDER_SNAPSHOT_RETENTION_DAYS = 14;
export const BUILDER_SNAPSHOT_RETENTION_MS =
  BUILDER_SNAPSHOT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export function isSnapshotRestorable(
  snapshotUrl: string | null | undefined,
  snapshotCreatedAt: Date | null | undefined,
  nowMs: number = Date.now(),
  retentionMs: number = BUILDER_SNAPSHOT_RETENTION_MS,
): boolean {
  if (!snapshotUrl || !snapshotUrl.trim()) {
    return false;
  }
  if (!snapshotCreatedAt) {
    return false;
  }
  const ageMs = nowMs - snapshotCreatedAt.getTime();
  return ageMs >= 0 && ageMs <= retentionMs;
}

export type SandboxComputeTier = "standard" | "heavy";

export interface SandboxPlanPolicy {
  sharedVm: boolean;
  /** Default vCPU count (1 vCPU / 2 GiB standard across all plans; Scale may opt into 2 vCPU / 4 GiB per project). */
  vcpus: number;
  maxConcurrentActiveVms: number;
  autoSuspendSeconds: number;
  autoHibernateSeconds: number;
  /** Primary (most recently active) VM idle-destroy threshold in seconds. */
  autoDestroySeconds: number;
  /** Secondary / extra active VMs (slots #2..N) aggressive idle-destroy threshold in seconds. */
  secondaryAutoDestroySeconds: number;
  /** Included $0-drain 1-vCPU-equivalent sandbox hours per billing cycle. */
  monthlyActiveHoursLimit: number;
  /** Whether paid balance overflow ($0.12/hr 1 vCPU, $0.24/hr 2 vCPU) is enabled once included hours run out. */
  overflowAllowed: boolean;
  /** Whether this plan may opt into 2 vCPU / 4 GiB Heavy VMs per project. */
  heavyVmAllowed: boolean;
  maxSavedSnapshots: number;
  snapshotRetentionDays: number;
}

export function getSandboxPlanPolicy(
  planId: string | null | undefined,
  _isAdmin = false,
): SandboxPlanPolicy {
  const plan = getPlanDefinition(planId);
  if (plan.tier === "free") {
    return {
      sharedVm: true,
      vcpus: STARTER_SANDBOX_VCPUS,
      maxConcurrentActiveVms: 1,
      autoSuspendSeconds: 120,
      autoHibernateSeconds: 120,
      autoDestroySeconds: 120,
      secondaryAutoDestroySeconds: 120,
      monthlyActiveHoursLimit: plan.sandboxHoursCap, // 2h hard cap
      overflowAllowed: false,
      heavyVmAllowed: false,
      maxSavedSnapshots: 3,
      snapshotRetentionDays: plan.snapshotRetentionDays,
    };
  }

  if (plan.tier === "sprint") {
    return {
      sharedVm: true,
      vcpus: STARTER_SANDBOX_VCPUS,
      maxConcurrentActiveVms: plan.maxConcurrentVms, // 1 concurrent VM
      autoSuspendSeconds: 180,
      autoHibernateSeconds: 180,
      autoDestroySeconds: 180,
      secondaryAutoDestroySeconds: 180,
      monthlyActiveHoursLimit: plan.sandboxHoursCap, // 6h wk / 12h mo
      overflowAllowed: true,
      heavyVmAllowed: false,
      maxSavedSnapshots: 10,
      snapshotRetentionDays: plan.snapshotRetentionDays,
    };
  }

  if (plan.tier === "scale") {
    return {
      sharedVm: false,
      vcpus: STARTER_SANDBOX_VCPUS, // 1 vCPU default; opt-in 2 vCPU Heavy VM toggle per project
      maxConcurrentActiveVms: plan.maxConcurrentVms, // 6 concurrent VMs
      autoSuspendSeconds: 300,
      autoHibernateSeconds: 300,
      autoDestroySeconds: 300, // Primary VM: 5 min
      secondaryAutoDestroySeconds: 90, // Secondary VMs (#2-#6): 90s
      monthlyActiveHoursLimit: plan.sandboxHoursCap, // 20h wk / 50h mo
      overflowAllowed: true,
      heavyVmAllowed: true,
      maxSavedSnapshots: 30,
      snapshotRetentionDays: plan.snapshotRetentionDays, // 30-day snapshots
    };
  }

  // Builder (weekly / monthly): 3 concurrent VMs (1 vCPU / 2 GiB), tiered 180s / 60s destroy
  return {
    sharedVm: false,
    vcpus: STARTER_SANDBOX_VCPUS,
    maxConcurrentActiveVms: plan.maxConcurrentVms, // 3 concurrent VMs
    autoSuspendSeconds: 180,
    autoHibernateSeconds: 180,
    autoDestroySeconds: 180, // Primary VM: 3 min
    secondaryAutoDestroySeconds: 60, // Secondary VMs (#2-#3): 60s
    monthlyActiveHoursLimit: plan.sandboxHoursCap, // 10h wk / 20h mo
    overflowAllowed: true,
    heavyVmAllowed: false,
    maxSavedSnapshots: 25,
    snapshotRetentionDays: plan.snapshotRetentionDays,
  };
}

export interface WorkflowRunPlanLimits {
  maxSteps: number;
  windowDurationMs: number;
  maxAutoContinuations: number;
}

/**
 * Plan-tiered background execution caps:
 * - Free:    30m single window, 0 auto-continues (30m max), 50 steps/turn
 * - Sprint:  2h window, 1 background auto-continue (4h max), 200 steps/turn
 * - Builder: 4h window, 3 background auto-continues (16h max), 400 steps/turn
 * - Scale:   4h window, 5 background auto-continues (24h max), 500 steps/turn
 */
export function getWorkflowRunPlanLimits(
  planId: string | null | undefined,
  isAdmin = false,
): WorkflowRunPlanLimits {
  if (isAdmin) {
    return {
      maxSteps: 500,
      windowDurationMs: 4 * 60 * 60 * 1000,
      maxAutoContinuations: 5,
    };
  }
  const plan = getPlanDefinition(planId);
  if (plan.tier === "free") {
    return {
      maxSteps: 50,
      windowDurationMs: 30 * 60 * 1000,
      maxAutoContinuations: 0,
    };
  }
  if (plan.tier === "sprint") {
    return {
      maxSteps: 200,
      windowDurationMs: 2 * 60 * 60 * 1000,
      maxAutoContinuations: 1,
    };
  }
  if (plan.tier === "scale") {
    return {
      maxSteps: 500,
      windowDurationMs: 4 * 60 * 60 * 1000,
      maxAutoContinuations: 5,
    };
  }
  return {
    maxSteps: 400,
    windowDurationMs: 4 * 60 * 60 * 1000,
    maxAutoContinuations: 3,
  };
}

/**
 * Resolves sandbox vCPU allocation strictly from verified plan + project
 * `sandboxTier` (never trusting raw client vCPU numbers):
 * - Standard (`"standard"` or unset): 1 vCPU / 2 GiB on all plans.
 * - Heavy (`"heavy"`): 2 vCPU / 4 GiB ONLY when plan is Scale (`scale_weekly` /
 *   `scale_monthly` / legacy `max`) or admin. Non-Scale tiers are always clamped
 *   back to 1 vCPU.
 */
export function resolveSandboxVcpusForPlan(input: {
  planId: string | null | undefined;
  isAdmin?: boolean;
  sandboxTier?: SandboxComputeTier | string | null;
  providerType?: string | null;
  isHobbyProfile?: boolean;
}): number {
  if (input.providerType === "vercel" && input.isHobbyProfile) {
    return STARTER_SANDBOX_VCPUS;
  }

  const policy = getSandboxPlanPolicy(input.planId, Boolean(input.isAdmin));
  if (input.sandboxTier === "heavy" && policy.heavyVmAllowed) {
    return HIGH_SUBSCRIBER_SANDBOX_VCPUS;
  }
  return STARTER_SANDBOX_VCPUS;
}

export interface SessionSandboxCandidate {
  id: string;
  status: string;
  sandboxState: SandboxState | null;
  projectId?: string | null;
  repoOwner?: string | null;
  repoName?: string | null;
  lastActivityAt?: Date | null;
  updatedAt?: Date | null;
}

/**
 * Returns the logical sandbox sharing scope for a session:
 * - Sessions belonging to the same folder/repo project share one sandbox
 *   (each session still runs in its own isolated working directory inside it).
 * - Standalone sessions (no project and no repo) get their own scope.
 */
export function getSessionSandboxGroupKey(session: {
  id: string;
  projectId?: string | null;
  repoOwner?: string | null;
  repoName?: string | null;
}): string {
  if (session.repoOwner && session.repoName) {
    return `repo:${session.repoOwner.toLowerCase()}/${session.repoName.toLowerCase()}`;
  }
  if (session.projectId) {
    return `project:${session.projectId}`;
  }
  return `session:${session.id}`;
}

export type FreeTierSandboxResolution =
  | { mode: "dedicated" }
  | { mode: "detach-and-provision-fresh" }
  | { mode: "keep-existing" }
  | {
      mode: "attach-existing";
      sourceSessionId: string;
      targetState: SandboxState;
    }
  | { mode: "provision-first" };

/**
 * Extracts the durable runtime handle for a sandbox state so we can detect
 * whether two sessions share the same underlying VM/container.
 */
export function getSandboxRuntimeHandle(
  state: SandboxState | null | undefined,
): string | null {
  if (!state || typeof state !== "object") {
    return null;
  }

  const record = state as unknown as Record<string, unknown>;
  if (typeof record.machineId === "string" && record.machineId.length > 0) {
    return `${String(record.type)}:${record.machineId}`;
  }
  if (typeof record.sandboxId === "string" && record.sandboxId.length > 0) {
    return `${String(record.type)}:${record.sandboxId}`;
  }
  return null;
}

export function isSandboxSharedAcrossSessions(
  sessionId: string,
  sandboxState: SandboxState | null | undefined,
  allUserSessions: SessionSandboxCandidate[],
  options?: {
    activeOnly?: boolean;
    excludeGroupKey?: string | null;
  },
): boolean {
  const handle = getSandboxRuntimeHandle(sandboxState);
  if (!handle) {
    return false;
  }

  return allUserSessions.some((other) => {
    if (other.id === sessionId) return false;
    if (options?.activeOnly && other.status === "archived") return false;
    if (
      options?.excludeGroupKey &&
      getSessionSandboxGroupKey(other) === options.excludeGroupKey
    ) {
      return false;
    }
    return getSandboxRuntimeHandle(other.sandboxState) === handle;
  });
}

function pickBestSandboxCandidate(
  candidates: SessionSandboxCandidate[],
): SessionSandboxCandidate | undefined {
  return candidates.toSorted((a, b) => {
    // Prefer non-archived sessions first, then most recently active/updated.
    const aActive = a.status !== "archived" ? 1 : 0;
    const bActive = b.status !== "archived" ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    const aTime = (a.lastActivityAt ?? a.updatedAt)?.getTime() ?? 0;
    const bTime = (b.lastActivityAt ?? b.updatedAt)?.getTime() ?? 0;
    return bTime - aTime;
  })[0];
}

/**
 * Pure policy for sandbox reuse, project-level sandbox sharing, and
 * paid-upgrade self-healing:
 *
 * - Free / Plus non-admin users (`sharedVm: true`): share a single reusable
 *   sandbox across all chats so multiple concurrent chats never exceed 1 VM.
 *
 * - Builder / Pro / Max / Admin users (`sharedVm: false`):
 *   - Chats under the same project (same `projectId` or same GitHub
 *     `repoOwner/repoName`) share one sandbox so many chats under a project can
 *     run concurrently without spinning up redundant VMs.
 *   - Sessions in different projects (or standalone sessions) get dedicated
 *     sandboxes up to `maxConcurrentActiveVms`.
 *   - If a session previously shared a free-tier sandbox with a session from a
 *     *different* project, automatically detach and provision fresh.
 */
export function resolveFreeTierSandboxReuse(input: {
  currentSessionId: string;
  currentSandboxState: SandboxState | null | undefined;
  currentProjectId?: string | null;
  currentRepoOwner?: string | null;
  currentRepoName?: string | null;
  requestedProviderType: string;
  userPlan: string | null | undefined;
  isAdmin?: boolean;
  userSessions: SessionSandboxCandidate[];
}): FreeTierSandboxResolution {
  const plan = getPlanDefinition(input.userPlan);
  const isSharedPlan = plan.id === "free" || plan.id === "plus";

  const hasProjectScope = Boolean(
    input.currentProjectId || (input.currentRepoOwner && input.currentRepoName),
  );
  const currentGroupKey = getSessionSandboxGroupKey({
    id: input.currentSessionId,
    projectId: input.currentProjectId,
    repoOwner: input.currentRepoOwner,
    repoName: input.currentRepoName,
  });

  if (!isSharedPlan) {
    // Only detach if sharing a sandbox with a session OUTSIDE this project
    // (e.g., upgraded from Free/Plus shared VM). Sharing within the same
    // project is intentional and kept intact!
    const sharedOutsideProject = isSandboxSharedAcrossSessions(
      input.currentSessionId,
      input.currentSandboxState,
      input.userSessions,
      { excludeGroupKey: hasProjectScope ? currentGroupKey : null },
    );
    if (sharedOutsideProject) {
      return { mode: "detach-and-provision-fresh" };
    }

    if (getSandboxRuntimeHandle(input.currentSandboxState) !== null) {
      return { mode: "dedicated" };
    }

    // If this session belongs to a project, reuse an existing sandbox from a
    // sibling session in the exact same project so project chats share 1 VM.
    if (hasProjectScope) {
      const sameProjectCandidates = input.userSessions.filter((s) => {
        if (s.id === input.currentSessionId) return false;
        if (s.status === "archived") return false;
        if (!s.sandboxState) return false;
        if (String(s.sandboxState.type) !== input.requestedProviderType) {
          return false;
        }
        if (getSandboxRuntimeHandle(s.sandboxState) === null) return false;
        return getSessionSandboxGroupKey(s) === currentGroupKey;
      });
      const bestProjectMatch = pickBestSandboxCandidate(sameProjectCandidates);
      if (bestProjectMatch?.sandboxState) {
        return {
          mode: "attach-existing",
          sourceSessionId: bestProjectMatch.id,
          targetState: bestProjectMatch.sandboxState,
        };
      }
    }

    return { mode: "dedicated" };
  }

  if (getSandboxRuntimeHandle(input.currentSandboxState) !== null) {
    return { mode: "keep-existing" };
  }

  const candidates = input.userSessions.filter((s) => {
    if (s.id === input.currentSessionId) return false;
    if (!s.sandboxState) return false;
    if (String(s.sandboxState.type) !== input.requestedProviderType) {
      return false;
    }
    return getSandboxRuntimeHandle(s.sandboxState) !== null;
  });

  const best = pickBestSandboxCandidate(candidates);
  if (best?.sandboxState) {
    return {
      mode: "attach-existing",
      sourceSessionId: best.id,
      targetState: best.sandboxState,
    };
  }

  return { mode: "provision-first" };
}

export interface IdleSandboxEvictionCandidate {
  handle: string;
  state: SandboxState;
  sessionIds: string[];
  lastActivityMs: number;
}

/**
 * Selects the least-recently-used IDLE sandboxes to reclaim when a dedicated-VM
 * user (e.g. Builder with 3 sandboxes) is about to provision a new sandbox while
 * already holding `>= maxConcurrentActiveVms` distinct VMs across completed/idle
 * sessions. Never evicts a sandbox that currently has an actively running turn.
 */
export function selectIdleSandboxesToEvict(input: {
  currentSessionId: string;
  currentSandboxState?: SandboxState | null;
  requestedProviderType: string;
  maxConcurrentActiveVms: number;
  userSessions: SessionSandboxCandidate[];
  busySessionIds: ReadonlySet<string>;
}): IdleSandboxEvictionCandidate[] {
  if (input.maxConcurrentActiveVms <= 0) {
    return [];
  }

  const currentHandle = getSandboxRuntimeHandle(input.currentSandboxState);
  const byHandle = new Map<
    string,
    {
      state: SandboxState;
      sessionIds: string[];
      lastActivityMs: number;
      hasBusySession: boolean;
    }
  >();

  for (const s of input.userSessions) {
    if (s.status === "archived" || !s.sandboxState) continue;
    if (String(s.sandboxState.type) !== input.requestedProviderType) continue;
    const handle = getSandboxRuntimeHandle(s.sandboxState);
    if (!handle || handle === currentHandle) continue;

    const activityMs = (s.lastActivityAt ?? s.updatedAt)?.getTime() ?? 0;
    const isBusy =
      s.id === input.currentSessionId || input.busySessionIds.has(s.id);
    const existing = byHandle.get(handle);
    if (existing) {
      existing.sessionIds.push(s.id);
      if (activityMs > existing.lastActivityMs) {
        existing.lastActivityMs = activityMs;
      }
      if (isBusy) {
        existing.hasBusySession = true;
      }
    } else {
      byHandle.set(handle, {
        state: s.sandboxState,
        sessionIds: [s.id],
        lastActivityMs: activityMs,
        hasBusySession: isBusy,
      });
    }
  }

  const distinctCount = byHandle.size;
  if (distinctCount < input.maxConcurrentActiveVms) {
    return [];
  }

  const slotsToReclaim = distinctCount - input.maxConcurrentActiveVms + 1;
  const idleCandidates: IdleSandboxEvictionCandidate[] = [];
  for (const [handle, entry] of byHandle.entries()) {
    if (entry.hasBusySession) continue;
    idleCandidates.push({
      handle,
      state: entry.state,
      sessionIds: entry.sessionIds,
      lastActivityMs: entry.lastActivityMs,
    });
  }

  idleCandidates.sort((a, b) => a.lastActivityMs - b.lastActivityMs);
  return idleCandidates.slice(0, slotsToReclaim);
}
