/**
 * Pure in-memory tracker for a single Vercel Workflow run.
 * Zero extra `"use step"` calls — records step invocations by name, LLM step
 * count, retry recoveries, and estimated serialized payload bytes, then
 * produces a compact summary snapshot to persist at turn completion.
 */

import {
  mergeAgentPhaseTiming,
  type AgentPhaseTiming,
  type AggregateAgentPhaseTiming,
} from "@/lib/chat/agent-phase-timing";

const EVENTS_PER_STEP = 3; // step_created + step_started + step_completed
const RUN_LIFECYCLE_EVENTS = 3; // run_created + run_started + run_completed

export type WorkflowStopCause =
  | "stop"
  | "completed"
  | "segment_handoff"
  | "approval_waiting"
  | "loop_guard"
  | "zero_progress"
  | "identical_tool_loop"
  | "usage_unverified"
  | "settlement_unconfirmed"
  | "compaction_unconfirmed"
  | "invalid_review_submission"
  | "sandbox_capacity_blocked"
  | "workspace_recovery_blocked"
  | "credit_exhausted"
  | "window_exhausted"
  | "spend_capped"
  | "max_steps"
  | "aborted"
  | "timed_out"
  | "error";

/** A stream ending is not the same as a successfully completed task. */
export type TurnCompletionOutcome = "succeeded" | "waiting" | "incomplete";

type TurnCompletionInput = {
  finalFinishReason?: string | null;
  terminalText: string;
  verifiedReviewSubmission?: boolean;
  explicitCause?: WorkflowStopCause | null;
  wasAborted: boolean;
  wasTimedOut: boolean;
  creditExhausted: boolean;
  windowExhausted: boolean;
  turnSpendCapped: boolean;
  exhaustedMaxSteps: boolean;
  hasPendingInteraction: boolean;
  hasUnsettledToolExecution: boolean;
};

export function classifyTurnCompletion(
  params: TurnCompletionInput,
): TurnCompletionOutcome {
  if (
    params.explicitCause ||
    params.wasAborted ||
    params.wasTimedOut ||
    params.creditExhausted ||
    params.windowExhausted ||
    params.turnSpendCapped ||
    params.exhaustedMaxSteps
  ) {
    return "incomplete";
  }
  if (params.hasPendingInteraction) return "waiting";
  if (params.hasUnsettledToolExecution) return "incomplete";
  const terminalFinish =
    params.finalFinishReason === "stop" ||
    (params.finalFinishReason === "tool-calls" &&
      params.verifiedReviewSubmission === true);
  return terminalFinish && params.terminalText.trim()
    ? "succeeded"
    : "incomplete";
}

/** Unknown or partially streamed tool state must never release a queued turn. */
export function hasUnsettledToolParts(parts: readonly unknown[]): boolean {
  return parts.some((part) => {
    if (!part || typeof part !== "object" || !("type" in part)) return false;
    const type = part.type;
    if (
      typeof type !== "string" ||
      (!type.startsWith("tool-") && type !== "dynamic-tool")
    ) {
      return false;
    }
    return (
      !("state" in part) ||
      (part.state !== "output-available" &&
        part.state !== "output-error" &&
        part.state !== "output-denied")
    );
  });
}

/** An explicitly queued USER message is independent of success side effects.
 * Known, finished partial responses can drain it; unknown tool state and
 * unknown/interrupted runs cannot. The blocked prompt remains queued. */
export function canChainQueuedUserTurn(
  params: Omit<TurnCompletionInput, "terminalText"> & {
    isManagedAutomatedRun: boolean;
  },
): boolean {
  return (
    !params.isManagedAutomatedRun &&
    !params.explicitCause &&
    !params.wasAborted &&
    !params.wasTimedOut &&
    !params.creditExhausted &&
    !params.windowExhausted &&
    !params.turnSpendCapped &&
    !params.exhaustedMaxSteps &&
    !params.hasPendingInteraction &&
    !params.hasUnsettledToolExecution &&
    (params.finalFinishReason === "stop" ||
      params.finalFinishReason === "length" ||
      params.finalFinishReason === "content-filter")
  );
}

/** A telemetry write retry must retain the already resolved semantic outcome;
 * only an actual unexpected failure can supersede it. */
export function resolveTerminalTelemetryRetryStopCause(params: {
  resolvedCause?: WorkflowStopCause;
  terminalFailed: boolean;
  unexpectedFailure: boolean;
}): WorkflowStopCause {
  if (
    params.unexpectedFailure ||
    (params.terminalFailed &&
      (params.resolvedCause === "stop" || params.resolvedCause === "completed"))
  ) {
    return "error";
  }
  return params.resolvedCause ?? "error";
}

export function resolveWorkflowStopCause(params: {
  explicitCause?: WorkflowStopCause | null;
  wasAborted?: boolean;
  wasTimedOut?: boolean;
  creditExhausted?: boolean;
  windowExhausted?: boolean;
  turnSpendCapped?: boolean;
  exhaustedMaxSteps?: boolean;
  hasPendingApproval?: boolean;
  finalFinishReason?: string | null;
  completionOutcome?: TurnCompletionOutcome;
  verifiedReviewSubmission?: boolean;
}): WorkflowStopCause {
  if (params.explicitCause) return params.explicitCause;
  if (params.wasAborted) return "aborted";
  if (params.wasTimedOut) return "timed_out";
  if (params.creditExhausted) return "credit_exhausted";
  if (params.windowExhausted) return "window_exhausted";
  if (params.turnSpendCapped) return "spend_capped";
  if (params.hasPendingApproval) return "approval_waiting";
  if (params.exhaustedMaxSteps) return "max_steps";
  if (params.completionOutcome === "waiting") return "approval_waiting";
  if (params.completionOutcome === "incomplete") return "error";
  if (params.finalFinishReason === "stop") return "stop";
  if (
    params.finalFinishReason === "tool-calls" &&
    params.completionOutcome === "succeeded" &&
    params.verifiedReviewSubmission === true
  )
    return "completed";
  return "error";
}

export interface WorkflowTelemetrySnapshot {
  workflowRunId: string;
  chatId: string;
  sessionId: string;
  userId: string;
  modelId: string | null;
  segmentIndex: number;
  llmSteps: number;
  totalStepCalls: number;
  estimatedEvents: number;
  retryRecoveries: number;
  totalSerializedBytes: number;
  maxStepInputBytes: number;
  durationMs: number;
  finishReason: WorkflowStopCause | string;
  stepCountsJson: Record<string, number>;
  phaseTimingJson?: AggregateAgentPhaseTiming;
}

export class WorkflowTelemetryTracker {
  private readonly stepCounts: Record<string, number> = {};
  private llmSteps = 0;
  private phaseTiming: AggregateAgentPhaseTiming | null = null;
  private totalStepCalls = 0;
  private retryRecoveries = 0;
  private totalSerializedBytes = 0;
  private maxStepInputBytes = 0;

  constructor(
    private readonly meta: {
      workflowRunId: string;
      chatId: string;
      sessionId: string;
      userId: string;
      segmentIndex: number;
      startedAtMs: number;
    },
  ) {}

  recordStep(
    stepName: string,
    opts?: {
      isLlmStep?: boolean;
      inputBytes?: number;
      outputBytes?: number;
    },
  ): void {
    this.stepCounts[stepName] = (this.stepCounts[stepName] ?? 0) + 1;
    this.totalStepCalls += 1;
    if (opts?.isLlmStep) {
      this.llmSteps += 1;
    }
    const inBytes = opts?.inputBytes ?? 0;
    const outBytes = opts?.outputBytes ?? 0;
    this.totalSerializedBytes += inBytes + outBytes;
    if (inBytes > this.maxStepInputBytes) {
      this.maxStepInputBytes = inBytes;
    }
  }

  recordAgentPhaseTiming(sample: AgentPhaseTiming | undefined): void {
    this.phaseTiming = mergeAgentPhaseTiming(this.phaseTiming, sample);
  }

  recordRetryRecovery(): void {
    this.retryRecoveries += 1;
  }

  getTotalSerializedBytes(): number {
    return this.totalSerializedBytes;
  }

  snapshot(params: {
    modelId?: string | null;
    finishReason: string;
    nowMs?: number;
  }): WorkflowTelemetrySnapshot {
    const now = params.nowMs ?? Date.now();
    return {
      workflowRunId: this.meta.workflowRunId,
      chatId: this.meta.chatId,
      sessionId: this.meta.sessionId,
      userId: this.meta.userId,
      modelId: params.modelId ?? null,
      segmentIndex: this.meta.segmentIndex,
      llmSteps: this.llmSteps,
      totalStepCalls: this.totalStepCalls,
      estimatedEvents:
        RUN_LIFECYCLE_EVENTS + this.totalStepCalls * EVENTS_PER_STEP,
      retryRecoveries: this.retryRecoveries,
      totalSerializedBytes: this.totalSerializedBytes,
      maxStepInputBytes: this.maxStepInputBytes,
      durationMs: Math.max(0, now - this.meta.startedAtMs),
      finishReason: params.finishReason,
      stepCountsJson: { ...this.stepCounts },
      ...(this.phaseTiming ? { phaseTimingJson: this.phaseTiming } : {}),
    };
  }
}
