import type { SandboxState } from "@entry-agents/sandbox";
import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { chats, sessions } from "@/lib/db/schema";
import { ACTIVE_CHAT_RUN_STATUSES } from "@/lib/db/sessions";
import { getPlanDefinition } from "./plans";
import { isSandboxActive } from "@/lib/sandbox/utils";
import {
  getSandboxPlanPolicy,
  getSandboxRuntimeHandle,
  getSessionSandboxGroupKey,
} from "./sandbox-limits";

export const ACTIVE_RUN_STALE_MS = 15 * 60 * 1000;
export const MAX_CONCURRENT_CHAT_RUNS_PER_GROUP = 6;
export const ADMIN_MAX_CONCURRENT_CHAT_RUNS_PER_GROUP = 12;
// Source compatibility for existing callers/tests; this is chat admission,
// not an actual provider operation semaphore.
export const MAX_CONCURRENT_TURNS_PER_SANDBOX =
  MAX_CONCURRENT_CHAT_RUNS_PER_GROUP;
export const ADMIN_MAX_CONCURRENT_TURNS_PER_SANDBOX =
  ADMIN_MAX_CONCURRENT_CHAT_RUNS_PER_GROUP;

export interface TurnSessionScope {
  id: string;
  projectId?: string | null;
  repoOwner?: string | null;
  repoName?: string | null;
  sandboxState?: SandboxState | null;
  /** Persisted lifecycle status, not provider liveness. */
  lifecycleState?: string | null;
}

export interface ActiveChatTurnSnapshot {
  chatId: string;
  sessionId: string;
  workflowRunId: string | null;
  status: string;
  runStatusUpdatedAt: Date | null;
  projectId?: string | null;
  repoOwner?: string | null;
  repoName?: string | null;
  sandboxState?: SandboxState | null;
  /** Persisted lifecycle status, not provider liveness. */
  lifecycleState?: string | null;
}

export type TurnConcurrencyDecision =
  | {
      allowed: true;
      targetSlotKey: string;
      usesExistingSandbox: boolean;
      activeDistinctSandboxes: number;
      maxConcurrentSandboxes: number;
      sameSandboxActiveTurns: number;
      sameChatGroupActiveTurns: number;
    }
  | {
      allowed: false;
      reason: string;
      code:
        | "SANDBOX_LIMIT_REACHED"
        | "PER_SANDBOX_CONCURRENCY_REACHED"
        | "CHAT_RUN_CONCURRENCY_REACHED";
      targetSlotKey: string;
      activeDistinctSandboxes: number;
      maxConcurrentSandboxes: number;
      sameSandboxActiveTurns: number;
      sameChatGroupActiveTurns: number;
    };

/** Only an active, non-retired runtime reference is counted as a reported
 * occupied sandbox. This is DB evidence, never a provider liveness check.
 * Legacy pure-policy callers may omit lifecycleState; actual DB rows always
 * carry it, so retained/null lifecycle rows are not counted as active. */
function reportedActiveSandboxHandle(scope: TurnSessionScope): string | null {
  if (
    (scope.lifecycleState !== undefined && scope.lifecycleState !== "active") ||
    !isSandboxActive(scope.sandboxState)
  )
    return null;
  if (
    scope.sandboxState.type === "boxd" &&
    (!scope.sandboxState.machineName ||
      /^entry-undefined(?:-|$)/.test(scope.sandboxState.machineName))
  )
    return null;
  return getSandboxRuntimeHandle(scope.sandboxState);
}

/** Logical chat-admission group (not a physical allocation). Shared plans
 * maintain their account-wide cap; other plans retain their existing
 * session/project/active-handle grouping for chat-run admission. */
export function resolveTurnSandboxSlotKey(
  session: TurnSessionScope,
  sharedVm: boolean,
): string {
  if (sharedVm) {
    return "shared-vm";
  }

  const runtimeHandle = reportedActiveSandboxHandle(session);
  if (runtimeHandle) {
    return `vm:${runtimeHandle}`;
  }

  return getSessionSandboxGroupKey(session);
}

/** Chat-run admission preserves the existing logical group ceiling.
 * Physical workspace limits are advisory here: actual allocations still
 * require the independent demand/admission transaction. Text-only runs,
 * including queued and retained workspaces, do not create a VM slot. */
export function evaluateTurnConcurrency(input: {
  planId: string | null | undefined;
  isAdmin?: boolean;
  targetChatId: string;
  targetWorkflowRunId?: string | null;
  targetSession: TurnSessionScope;
  activeRuns: ActiveChatTurnSnapshot[];
  nowMs?: number;
  staleMs?: number;
}): TurnConcurrencyDecision {
  const isAdmin = Boolean(input.isAdmin);
  const policy = getSandboxPlanPolicy(input.planId, isAdmin);
  const plan = getPlanDefinition(input.planId);
  const nowMs = input.nowMs ?? Date.now();
  const staleMs = input.staleMs ?? ACTIVE_RUN_STALE_MS;
  const maxPerChatGroup = isAdmin
    ? ADMIN_MAX_CONCURRENT_CHAT_RUNS_PER_GROUP
    : MAX_CONCURRENT_CHAT_RUNS_PER_GROUP;

  const targetSlotKey = resolveTurnSandboxSlotKey(
    input.targetSession,
    policy.sharedVm,
  );
  const targetGroupKey = getSessionSandboxGroupKey(input.targetSession);
  const targetHasProjectScope = Boolean(
    input.targetSession.projectId ||
    (input.targetSession.repoOwner && input.targetSession.repoName),
  );

  const physicalHandles = new Set<string>();
  const targetPhysicalHandle = reportedActiveSandboxHandle(input.targetSession);
  let sameSandboxActiveTurns = 0;
  let sameChatGroupActiveTurns = 0;
  let linkedPhysicalWorkspace = false;

  for (const run of input.activeRuns) {
    // Ignore the incoming chat itself or the same workflow run.
    if (run.chatId === input.targetChatId) continue;
    if (
      input.targetWorkflowRunId &&
      run.workflowRunId === input.targetWorkflowRunId
    ) {
      continue;
    }

    // Ignore stale runs that stopped heartbeating.
    if (
      run.runStatusUpdatedAt &&
      nowMs - run.runStatusUpdatedAt.getTime() > staleMs
    ) {
      continue;
    }

    const runScope: TurnSessionScope = {
      id: run.sessionId,
      projectId: run.projectId,
      repoOwner: run.repoOwner,
      repoName: run.repoName,
      sandboxState: run.sandboxState,
      lifecycleState: run.lifecycleState,
    };
    const runSlotKey = resolveTurnSandboxSlotKey(runScope, policy.sharedVm);
    const runGroupKey = getSessionSandboxGroupKey(runScope);

    // Preserve the existing logical chat group ceiling for sibling sessions.
    // A project association does not count as physical workspace occupancy.
    const sharesSandboxWithTarget =
      runSlotKey === targetSlotKey ||
      run.sessionId === input.targetSession.id ||
      (targetHasProjectScope && runGroupKey === targetGroupKey);

    const physicalHandle = reportedActiveSandboxHandle(runScope);
    if (physicalHandle) {
      physicalHandles.add(physicalHandle);
      if (physicalHandle === targetPhysicalHandle) sameSandboxActiveTurns += 1;
      if (sharesSandboxWithTarget) linkedPhysicalWorkspace = true;
    }
    if (sharesSandboxWithTarget) sameChatGroupActiveTurns += 1;
  }

  const counts = {
    activeDistinctSandboxes: physicalHandles.size,
    maxConcurrentSandboxes: policy.maxConcurrentActiveVms,
    sameSandboxActiveTurns,
    sameChatGroupActiveTurns,
  };
  if (sameChatGroupActiveTurns >= maxPerChatGroup) {
    return {
      allowed: false,
      code: "CHAT_RUN_CONCURRENCY_REACHED",
      reason: policy.sharedVm
        ? `Up to ${maxPerChatGroup} chats can run at once on your plan. Wait for one to finish.`
        : `Up to ${maxPerChatGroup} chats can run at once in the same chat group. Wait for one to finish.`,
      targetSlotKey,
      ...counts,
    };
  }

  const targetHasLiveSandbox = targetPhysicalHandle !== null;
  const usesExistingSandbox = linkedPhysicalWorkspace;
  if (usesExistingSandbox) {
    return {
      allowed: true,
      targetSlotKey,
      usesExistingSandbox: true,
      ...counts,
    };
  }

  // Standalone chats with no active VM (e.g. text-only Q&A, research, virtual_bash,
  // web_fetch, github_cli) do NOT occupy a sandbox slot and must never be blocked
  // by another chat's running VM. If the turn later invokes a real VM tool, lazy
  // sandbox provisioning enforces maxConcurrentActiveVms at that point.
  if (!targetHasLiveSandbox && !targetHasProjectScope) {
    return {
      allowed: true,
      targetSlotKey,
      usesExistingSandbox: false,
      ...counts,
    };
  }

  if (physicalHandles.size >= policy.maxConcurrentActiveVms) {
    const vmLabel =
      policy.maxConcurrentActiveVms === 1
        ? "1 concurrent sandbox"
        : `${policy.maxConcurrentActiveVms} concurrent sandboxes`;
    return {
      allowed: false,
      code: "SANDBOX_LIMIT_REACHED",
      reason: `Concurrent chat limit reached (${vmLabel} on ${plan.name}). Wait for a running chat to finish, or group related chats inside a project to run them in parallel.`,
      targetSlotKey,
      ...counts,
    };
  }

  return {
    allowed: true,
    targetSlotKey,
    usesExistingSandbox: false,
    ...counts,
  };
}

/**
 * Database-backed admission check called at workflow startup. Lazily verifies
 * workflow run liveness only when an active run would otherwise cause a block,
 * so crashed runs can never lock out subsequent turns.
 */
export async function checkAndAdmitConcurrentTurn(input: {
  userId: string;
  chatId: string;
  sessionId: string;
  workflowRunId: string;
  planId: string | null | undefined;
  isAdmin?: boolean;
}): Promise<TurnConcurrencyDecision> {
  const [targetRows, activeRows] = await Promise.all([
    db
      .select({
        id: sessions.id,
        projectId: sessions.projectId,
        repoOwner: sessions.repoOwner,
        repoName: sessions.repoName,
        sandboxState: sessions.sandboxState,
        lifecycleState: sessions.lifecycleState,
      })
      .from(sessions)
      .where(
        and(
          eq(sessions.id, input.sessionId),
          eq(sessions.userId, input.userId),
        ),
      )
      .limit(1),
    db
      .select({
        chatId: chats.id,
        sessionId: chats.sessionId,
        workflowRunId: chats.activeStreamId,
        status: chats.status,
        runStatusUpdatedAt: chats.runStatusUpdatedAt,
        projectId: sessions.projectId,
        repoOwner: sessions.repoOwner,
        repoName: sessions.repoName,
        sandboxState: sessions.sandboxState,
        lifecycleState: sessions.lifecycleState,
      })
      .from(chats)
      .innerJoin(sessions, eq(chats.sessionId, sessions.id))
      .where(
        and(
          eq(sessions.userId, input.userId),
          or(
            isNotNull(chats.activeStreamId),
            inArray(chats.status, [...ACTIVE_CHAT_RUN_STATUSES]),
          ),
        ),
      ),
  ]);

  const targetSession: TurnSessionScope = targetRows[0] ?? {
    id: input.sessionId,
  };

  const initialDecision = evaluateTurnConcurrency({
    planId: input.planId,
    isAdmin: input.isAdmin,
    targetChatId: input.chatId,
    targetWorkflowRunId: input.workflowRunId,
    targetSession,
    activeRuns: activeRows,
  });

  // The physical-cap result is advisory for text startup; actual workspace
  // acquisition rechecks its own admission. Do not query Workflow liveness
  // just to refine an advisory physical count a chat does not act on.
  if (
    initialDecision.allowed ||
    initialDecision.code === "SANDBOX_LIMIT_REACHED"
  ) {
    return initialDecision;
  }

  // Slow path: before blocking, verify whether the other active workflow runs
  // are truly still alive. Prune any dead/gone runs so crashed workflows never
  // falsely reject a user's prompt.
  try {
    const { verifyRunState } = await import("@/lib/workflow-run-recovery");
    const liveRuns: ActiveChatTurnSnapshot[] = [];
    for (const run of activeRows) {
      if (run.chatId === input.chatId) continue;
      if (!run.workflowRunId) {
        liveRuns.push(run);
        continue;
      }
      const outcome = await verifyRunState(run.workflowRunId).catch(
        () => "alive" as const,
      );
      if (outcome !== "gone") {
        liveRuns.push(run);
      }
    }

    return evaluateTurnConcurrency({
      planId: input.planId,
      isAdmin: input.isAdmin,
      targetChatId: input.chatId,
      targetWorkflowRunId: input.workflowRunId,
      targetSession,
      activeRuns: liveRuns,
    });
  } catch {
    return initialDecision;
  }
}
