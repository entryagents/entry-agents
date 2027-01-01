import {
  BOXD_SIZE_SPECS,
  normalizeBoxdSizeId,
  type BoxdSizeId,
  type SandboxState,
} from "@entry-agents/sandbox";
import { getPlanDefinition } from "./plans";
import { hasPersonalWorkspaceMarker } from "@entry-agents/sandbox/state.js";

export { BOXD_SIZE_SPECS, normalizeBoxdSizeId, type BoxdSizeId };

export const FREE_USER_MAX_SANDBOXES = 1;
export const FREE_USER_SANDBOX_INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000;
export const STARTER_SANDBOX_VCPUS = 1;
export const HIGH_SUBSCRIBER_SANDBOX_VCPUS = 2;
export const ULTRA_SUBSCRIBER_SANDBOX_VCPUS = 4;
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
export type SandboxSizeMode = "session_boost" | "pinned";

export interface SandboxPlanPolicy {
  sharedVm: boolean;
  /** Default vCPU count (1 vCPU / 4 GiB standard across all plans; Scale may opt into 2x8 or 4x16 per project). */
  vcpus: number;
  maxConcurrentActiveVms: number;
  /** Max total active vCPUs across concurrent VMs (Free/Sprint: 1, Builder: 3, Scale: 8). */
  maxConcurrentVcpus: number;
  /** Allowed Boxd machine size classes for this plan. */
  allowedSizes: readonly BoxdSizeId[];
  autoSuspendSeconds: number;
  autoHibernateSeconds: number;
  /** Primary (most recently active) VM idle-destroy threshold in seconds. */
  autoDestroySeconds: number;
  /** Secondary / extra active VMs (slots #2..N) aggressive idle-destroy threshold in seconds. */
  secondaryAutoDestroySeconds: number;
  /** Included $0-drain vCPU-hours per billing cycle. */
  monthlyActiveHoursLimit: number;
  /** Whether paid balance overflow ($0.12 / $0.24 / $0.48 per hr) is enabled once included hours run out. */
  overflowAllowed: boolean;
  /** Whether this plan may opt into 2x8 / 4x16 Heavy VMs per project. */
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
      maxConcurrentVcpus: 1,
      allowedSizes: ["1x4"],
      autoSuspendSeconds: 120,
      autoHibernateSeconds: 120,
      autoDestroySeconds: 120,
      secondaryAutoDestroySeconds: 120,
      monthlyActiveHoursLimit: plan.sandboxHoursCap, // 2 vCPU-hrs hard cap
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
      maxConcurrentVcpus: plan.maxConcurrentVcpus, // 1 vCPU
      allowedSizes: ["1x4"],
      autoSuspendSeconds: 180,
      autoHibernateSeconds: 180,
      autoDestroySeconds: 180,
      secondaryAutoDestroySeconds: 180,
      monthlyActiveHoursLimit: plan.sandboxHoursCap, // 6 wk / 12 mo vCPU-hrs
      overflowAllowed: true,
      heavyVmAllowed: false,
      maxSavedSnapshots: 10,
      snapshotRetentionDays: plan.snapshotRetentionDays,
    };
  }

  if (plan.tier === "scale") {
    return {
      sharedVm: false,
      vcpus: STARTER_SANDBOX_VCPUS, // 1x4 default; opt-in 2x8 or 4x16 per project
      maxConcurrentActiveVms: plan.maxConcurrentVms, // 6 concurrent VMs
      maxConcurrentVcpus: plan.maxConcurrentVcpus, // 8 active vCPUs max
      allowedSizes: ["1x4", "2x8", "4x16"],
      autoSuspendSeconds: 300,
      autoHibernateSeconds: 300,
      autoDestroySeconds: 300, // Primary VM: 5 min
      secondaryAutoDestroySeconds: 90, // Secondary VMs (#2-#6): 90s
      monthlyActiveHoursLimit: plan.sandboxHoursCap, // 20 wk / 60 mo vCPU-hrs
      overflowAllowed: true,
      heavyVmAllowed: true,
      maxSavedSnapshots: 30,
      snapshotRetentionDays: plan.snapshotRetentionDays, // 30-day snapshots
    };
  }

  // Builder (weekly / monthly): 3 concurrent VMs (1x4), tiered 180s / 60s destroy
  return {
    sharedVm: false,
    vcpus: STARTER_SANDBOX_VCPUS,
    maxConcurrentActiveVms: plan.maxConcurrentVms, // 3 concurrent VMs
    maxConcurrentVcpus: plan.maxConcurrentVcpus, // 3 active vCPUs
    allowedSizes: ["1x4"],
    autoSuspendSeconds: 180,
    autoHibernateSeconds: 180,
    autoDestroySeconds: 180, // Primary VM: 3 min
    secondaryAutoDestroySeconds: 60, // Secondary VMs (#2-#3): 60s
    monthlyActiveHoursLimit: plan.sandboxHoursCap, // 10 wk / 20 mo vCPU-hrs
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
 * Resolves the authoritative Boxd machine size strictly from the verified user
 * plan + project `sandboxSize` (with backwards-compatible fallback to legacy
 * `sandboxTier`). Never trusts raw vCPU/RAM values from clients.
 */
export function resolveSandboxSizeForPlan(input: {
  planId: string | null | undefined;
  isAdmin?: boolean;
  sandboxSize?: BoxdSizeId | string | null;
  sandboxTier?: SandboxComputeTier | string | null;
  providerType?: string | null;
  isHobbyProfile?: boolean;
}): BoxdSizeId {
  if (input.providerType === "vercel" && input.isHobbyProfile) {
    return "1x4";
  }
  const policy = getSandboxPlanPolicy(input.planId, Boolean(input.isAdmin));
  const candidate: BoxdSizeId = input.sandboxSize
    ? normalizeBoxdSizeId(input.sandboxSize)
    : input.sandboxTier === "heavy"
      ? "2x8"
      : "1x4";

  if (policy.allowedSizes.includes(candidate)) {
    return candidate;
  }
  return "1x4";
}

/**
 * Resolves sandbox vCPU allocation strictly from verified plan + project
 * `sandboxSize` / legacy `sandboxTier`:
 * - `"1x4"` (default on all plans): 1 vCPU / 4 GiB.
 * - `"2x8"` (Scale only): 2 vCPU / 8 GiB.
 * - `"4x16"` (Scale only): 4 vCPU / 16 GiB.
 */
export function resolveSandboxVcpusForPlan(input: {
  planId: string | null | undefined;
  isAdmin?: boolean;
  sandboxSize?: BoxdSizeId | string | null;
  sandboxTier?: SandboxComputeTier | string | null;
  providerType?: string | null;
  isHobbyProfile?: boolean;
}): number {
  const resolvedSize = resolveSandboxSizeForPlan(input);
  return BOXD_SIZE_SPECS[resolvedSize].vcpu;
}

export interface SessionSandboxCandidate {
  id: string;
  status: string;
  kind?: string | null;
  readOnlyGithub?: boolean | null;
  sandboxState: SandboxState | null;
  projectId?: string | null;
  repoOwner?: string | null;
  repoName?: string | null;
  branch?: string | null;
  lifecycleState?: string | null;
  activeSandboxCommand?: unknown;
  sandboxProvisioningRunId?: string | null;
  lastActivityAt?: Date | null;
  updatedAt?: Date | null;
  /** Effective vCPU weight of this session's VM (defaults to 1 when omitted). */
  vcpus?: number | null;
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

export function isReadOnlyReviewSandbox(session: {
  kind?: string | null;
  readOnlyGithub?: boolean | null;
}): boolean {
  return session.kind === "pr_review" || session.readOnlyGithub === true;
}

/**
 * Pure policy for sandbox reuse, project-level sandbox sharing, and
 * paid-upgrade self-healing:
 *
 * - Free / Sprint shared plans (`sharedVm: true`): one physical workspace
 *   slot. Reuse is limited to compatible workspaces; a distinct project or
 *   checkout requires a separately admitted workspace after capacity is freed.
 *   Never attach incompatible project files merely to satisfy the slot cap.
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
  currentReviewIsolation?: boolean;
  currentSandboxState: SandboxState | null | undefined;
  currentProjectId?: string | null;
  currentRepoOwner?: string | null;
  currentRepoName?: string | null;
  currentBranch?: string | null;
  requestedProviderType: string;
  userPlan: string | null | undefined;
  isAdmin?: boolean;
  userSessions: SessionSandboxCandidate[];
}): FreeTierSandboxResolution {
  // No legacy workspace may attach to a physical VM that already has a
  // reserved personal-scope marker. Retain same-handle alias references
  // for verified recovery instead of transferring the global checkout.
  const currentHandle = getSandboxRuntimeHandle(input.currentSandboxState);
  const markedHandles = new Set(
    input.userSessions
      .filter((peer) => hasPersonalWorkspaceMarker(peer.sandboxState))
      .map((peer) => getSandboxRuntimeHandle(peer.sandboxState))
      .filter((handle): handle is string => handle !== null),
  );
  if (
    hasPersonalWorkspaceMarker(input.currentSandboxState) ||
    (currentHandle !== null && markedHandles.has(currentHandle))
  )
    return { mode: "detach-and-provision-fresh" };

  // A review model may run untrusted repository tests. Never attach it
  // to another session's VM, even if it reviews the same repository.
  if (input.currentReviewIsolation) {
    return isSandboxSharedAcrossSessions(
      input.currentSessionId,
      input.currentSandboxState,
      input.userSessions,
    )
      ? { mode: "detach-and-provision-fresh" }
      : { mode: "dedicated" };
  }
  const reviewCandidates = input.userSessions.filter(isReadOnlyReviewSandbox);
  if (
    isSandboxSharedAcrossSessions(
      input.currentSessionId,
      input.currentSandboxState,
      reviewCandidates,
    )
  ) {
    return { mode: "detach-and-provision-fresh" };
  }
  const reusableSessions = input.userSessions.filter((session) => {
    const handle = getSandboxRuntimeHandle(session.sandboxState);
    return (
      !isReadOnlyReviewSandbox(session) &&
      !hasPersonalWorkspaceMarker(session.sandboxState) &&
      (handle === null || !markedHandles.has(handle))
    );
  });
  const isSharedPlan = getSandboxPlanPolicy(
    input.userPlan,
    input.isAdmin,
  ).sharedVm;

  const hasProjectScope = Boolean(
    input.currentProjectId || (input.currentRepoOwner && input.currentRepoName),
  );
  const currentGroupKey = getSessionSandboxGroupKey({
    id: input.currentSessionId,
    projectId: input.currentProjectId,
    repoOwner: input.currentRepoOwner,
    repoName: input.currentRepoName,
  });

  const compatibleWorkspace = (candidate: SessionSandboxCandidate): boolean => {
    if (
      ["hibernating", "migrating", "restoring", "provisioning"].includes(
        candidate.lifecycleState ?? "",
      )
    )
      return false;
    const candidateHasScope = Boolean(
      candidate.projectId || (candidate.repoOwner && candidate.repoName),
    );
    if (!hasProjectScope && !candidateHasScope) return true;
    if (!hasProjectScope || !candidateHasScope) return false;
    if (getSessionSandboxGroupKey(candidate) !== currentGroupKey) return false;
    if (input.currentRepoOwner && input.currentRepoName) {
      // Missing persisted branches are legacy data. Only an explicit
      // mismatch proves the physical checkout would need to be changed.
      if (
        input.currentBranch &&
        candidate.branch &&
        input.currentBranch !== candidate.branch
      )
        return false;
    }
    return true;
  };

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
    const existingHandle = getSandboxRuntimeHandle(input.currentSandboxState);
    const incompatibleBranchAlias =
      existingHandle !== null &&
      input.userSessions.some(
        (other) =>
          other.id !== input.currentSessionId &&
          getSandboxRuntimeHandle(other.sandboxState) === existingHandle &&
          !compatibleWorkspace(other),
      );
    if (sharedOutsideProject || incompatibleBranchAlias) {
      return { mode: "detach-and-provision-fresh" };
    }

    if (getSandboxRuntimeHandle(input.currentSandboxState) !== null) {
      return { mode: "dedicated" };
    }

    // If this session belongs to a project, reuse an existing sandbox from a
    // sibling session in the exact same project so project chats share 1 VM.
    if (hasProjectScope) {
      const sameProjectCandidates = reusableSessions.filter((s) => {
        if (s.id === input.currentSessionId) return false;
        if (s.status === "archived") return false;
        if (!s.sandboxState) return false;
        if (String(s.sandboxState.type) !== input.requestedProviderType) {
          return false;
        }
        if (getSandboxRuntimeHandle(s.sandboxState) === null) return false;
        return compatibleWorkspace(s);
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

  const existingHandle = getSandboxRuntimeHandle(input.currentSandboxState);
  if (existingHandle !== null) {
    const incompatibleAlias = input.userSessions.some(
      (other) =>
        other.id !== input.currentSessionId &&
        getSandboxRuntimeHandle(other.sandboxState) === existingHandle &&
        !compatibleWorkspace(other),
    );
    return incompatibleAlias
      ? { mode: "detach-and-provision-fresh" }
      : { mode: "keep-existing" };
  }

  const candidates = reusableSessions.filter((s) => {
    if (s.id === input.currentSessionId) return false;
    if (!s.sandboxState) return false;
    if (String(s.sandboxState.type) !== input.requestedProviderType) {
      return false;
    }
    if (!compatibleWorkspace(s)) return false;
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
  vcpus: number;
}

/**
 * Selects the least-recently-used IDLE sandboxes to reclaim when a dedicated-VM
 * user (e.g. Builder 3 VMs / 3 vCPUs, Scale 6 VMs / 8 vCPUs) is about to boot
 * a new VM that would exceed `maxConcurrentActiveVms` OR `maxConcurrentVcpus`.
 * Never evicts a sandbox that currently has an actively running turn.
 */
type SandboxAdmissionInput = {
  currentSessionId: string;
  currentSandboxState?: SandboxState | null;
  requestedProviderType: string;
  maxConcurrentActiveVms: number;
  maxConcurrentVcpus?: number;
  requestedVcpus?: number;
  userSessions: SessionSandboxCandidate[];
  busySessionIds: ReadonlySet<string>;
};

/** A stale heartbeat does not prove a durable workflow has ended. */
export function getSandboxAdmissionBusySessionIds(
  rows: readonly {
    sessionId: string;
    status: string;
    activeStreamId?: string | null;
  }[],
): Set<string> {
  const live = new Set(["queued", "running", "sleeping", "resuming"]);
  return new Set(
    rows
      .filter((row) => row.activeStreamId || live.has(row.status))
      .map((row) => row.sessionId),
  );
}

export function hasSandboxAdmissionWriter(
  session: SessionSandboxCandidate,
): boolean {
  return Boolean(
    session.activeSandboxCommand ||
    session.sandboxProvisioningRunId ||
    ["provisioning", "restoring", "migrating", "hibernating"].includes(
      session.lifecycleState ?? "",
    ),
  );
}

export function selectIdleSandboxesToEvict(
  input: SandboxAdmissionInput,
): IdleSandboxEvictionCandidate[] {
  return planSandboxAdmission(input).evictions;
}

/** Plan admission before any destructive operation. An insufficient set of
 * idle victims is a refusal, never a partial eviction followed by overcommit. */
export function planSandboxAdmission(input: SandboxAdmissionInput): {
  allowed: boolean;
  evictions: IdleSandboxEvictionCandidate[];
} {
  if (input.maxConcurrentActiveVms <= 0) {
    return { allowed: false, evictions: [] };
  }
  const requestedVcpus = Math.max(1, Math.floor(input.requestedVcpus ?? 1));
  const maxVcpus =
    typeof input.maxConcurrentVcpus === "number" &&
    Number.isFinite(input.maxConcurrentVcpus) &&
    input.maxConcurrentVcpus > 0
      ? Math.floor(input.maxConcurrentVcpus)
      : Number.POSITIVE_INFINITY;

  const currentHandle = getSandboxRuntimeHandle(input.currentSandboxState);
  const markedHandles = new Set(
    input.userSessions
      .filter((s) => hasPersonalWorkspaceMarker(s.sandboxState))
      .map((s) => getSandboxRuntimeHandle(s.sandboxState))
      .filter((handle): handle is string => handle !== null),
  );
  const byHandle = new Map<
    string,
    {
      state: SandboxState;
      sessionIds: string[];
      lastActivityMs: number;
      hasBusySession: boolean;
      vcpus: number;
    }
  >();

  let reservedVmCount = 0;
  let reservedVcpuCount = 0;
  const knownHandles = new Set(
    input.userSessions
      .filter(
        (s) =>
          s.status !== "archived" ||
          input.busySessionIds.has(s.id) ||
          hasSandboxAdmissionWriter(s) ||
          hasPersonalWorkspaceMarker(s.sandboxState),
      )
      .map((s) => getSandboxRuntimeHandle(s.sandboxState))
      .filter((handle): handle is string => handle !== null),
  );
  for (const s of input.userSessions) {
    const writer = hasSandboxAdmissionWriter(s);
    if (
      s.sandboxState &&
      String(s.sandboxState.type) !== input.requestedProviderType
    )
      continue;
    const handle = getSandboxRuntimeHandle(s.sandboxState);
    if (!handle) {
      // An archive status does not settle a pending writer or prove that
      // its allocation never occurred. Count unresolved no-handle writers
      // until reconciliation, without reserving ordinary archived rows.
      if (s.id !== input.currentSessionId && writer) {
        reservedVmCount += 1;
        reservedVcpuCount += Math.max(1, s.vcpus ?? 1);
      }
      continue;
    }
    if (
      !s.sandboxState ||
      (handle === currentHandle && !markedHandles.has(handle)) ||
      !knownHandles.has(handle)
    )
      continue;

    const activityMs = (s.lastActivityAt ?? s.updatedAt)?.getTime() ?? 0;
    const isBusy =
      s.id === input.currentSessionId ||
      input.busySessionIds.has(s.id) ||
      writer ||
      hasPersonalWorkspaceMarker(s.sandboxState);
    const sessionVcpus =
      typeof s.vcpus === "number" && Number.isFinite(s.vcpus) && s.vcpus > 0
        ? Math.floor(s.vcpus)
        : 1;
    const existing = byHandle.get(handle);
    if (existing) {
      existing.sessionIds.push(s.id);
      if (activityMs > existing.lastActivityMs) {
        existing.lastActivityMs = activityMs;
      }
      if (isBusy) {
        existing.hasBusySession = true;
      }
      if (sessionVcpus > existing.vcpus) {
        existing.vcpus = sessionVcpus;
      }
    } else {
      byHandle.set(handle, {
        state: s.sandboxState,
        sessionIds: [s.id],
        lastActivityMs: activityMs,
        hasBusySession: isBusy,
        vcpus: sessionVcpus,
      });
    }
  }

  let activeVmCount = byHandle.size + reservedVmCount;
  let activeVcpuCount = reservedVcpuCount;
  for (const entry of byHandle.values()) {
    activeVcpuCount += entry.vcpus;
  }

  const fitsVmCount = activeVmCount + 1 <= input.maxConcurrentActiveVms;
  const fitsVcpuCount = activeVcpuCount + requestedVcpus <= maxVcpus;
  if (fitsVmCount && fitsVcpuCount) {
    return { allowed: true, evictions: [] };
  }

  const idleCandidates: IdleSandboxEvictionCandidate[] = [];
  for (const [handle, entry] of byHandle.entries()) {
    if (entry.hasBusySession) continue;
    idleCandidates.push({
      handle,
      state: entry.state,
      sessionIds: entry.sessionIds,
      lastActivityMs: entry.lastActivityMs,
      vcpus: entry.vcpus,
    });
  }

  idleCandidates.sort((a, b) => a.lastActivityMs - b.lastActivityMs);

  const selected: IdleSandboxEvictionCandidate[] = [];
  for (const candidate of idleCandidates) {
    if (
      activeVmCount + 1 <= input.maxConcurrentActiveVms &&
      activeVcpuCount + requestedVcpus <= maxVcpus
    ) {
      break;
    }
    selected.push(candidate);
    activeVmCount -= 1;
    activeVcpuCount -= candidate.vcpus;
  }

  const allowed =
    activeVmCount + 1 <= input.maxConcurrentActiveVms &&
    activeVcpuCount + requestedVcpus <= maxVcpus;
  return { allowed, evictions: allowed ? selected : [] };
}
