import { verifyStagedStartupPreflightGateStep } from "./startup-preflight-gate";
import {
  shouldApplyPlanWindows,
  shouldMonitorPlanLimits,
  getBillingMonitorStopReason,
  classifyProviderAbort,
  canRetryInterruptedStep,
  observeNewUiStepEvidence,
  type MonitorStopReason,
} from "@/lib/chat/background-runtime-policy";
import {
  makeContinuationModelProjection,
  restoreContinuationModelProjection,
  type ContinuationModelProjection,
} from "@/lib/compact/model-projection";
import {
  boundToolResultHistory,
  effectiveCompactionHistory,
  estimatedHistoryTokens,
  restoreCheckpointHistory,
  selectContinuationAssistant,
  selectPersistedContinuationOrigin,
  isPersistedAssistantCompactionNotice,
  matchesContinuationOriginPolicy,
  type ContinuationOriginPolicy,
  shouldMeasureHistory,
} from "@/lib/compact/continuation";
import {
  canRecoverCompletedStep,
  reconstructStepModelMessages,
} from "@/lib/chat/reconstruct-step-model-messages";
import {
  extractMentionReply,
  extractReviewFinalText,
} from "@/lib/review/publishable-output";
import { classifyAutomationOutcome } from "@/lib/automations/outcome";
import {
  evaluatePrReviewSubmission,
  readReviewSubmissionDiagnosticCode,
  projectReviewSubmissionBoundary,
  type ReviewSubmissionDiagnostic,
} from "@/lib/review/review-submission";
import type { ReviewSubmissionAttestation } from "@entry-agents/agent/review-submission";
import { collectReviewCoverageEvidence } from "@/lib/review/coverage-evidence";
import type {
  FinishReason,
  LanguageModelUsage,
  ModelMessage,
  UIMessageChunk,
} from "ai";
import { extractSessionFailureReason } from "@/lib/db/session-status-reconcile";
import type { SandboxState } from "@entry-agents/sandbox";
import {
  reportUndefined,
  withoutUndefined,
} from "@/app/workflows/serialization";
import {
  normalizeToolCallSignature,
  TurnLoopGuard,
} from "@/app/workflows/loop-guard";
import type { PlanUsageWindows } from "@/lib/billing/plans";
import type {
  createMcpToolSet,
  GithubApiResult,
  GithubRawCliResult,
  McpDiscoveredTool,
  OpenAgentCallOptions,
  SecretRedactor,
  VercelApiResult,
  VercelCliToolResult,
} from "@entry-agents/agent";
import {
  aggregateTurnSpeedFromSteps,
  TurnSpeedTracker,
} from "@entry-agents/agent/telemetry/speed-tracker";
import {
  generateWorkflowMessageId,
  isApiCallErrorLike,
  isToolUIPart,
  pruneReasoningBeforeLastMessage,
} from "@/lib/chat/ui-part-guards";
import { FatalError, getWorkflowMetadata, getWritable, sleep } from "workflow";
import {
  classifyManagedOccurrenceRunEntry,
  type ManagedOccurrenceLaunch,
} from "@/lib/automations/scheduled-occurrence-run-entry";
import {
  canScheduleRetryRecovery,
  decideTerminalReconcileNeeded,
  decideTerminalTelemetryNeeded,
  exhaustedGatewaySdkRequestIds,
  exhaustedManagedGatewayCircuitRequestIds,
  findProviderApiError,
  isRecoverableStepError,
  isTerminalProviderApiError,
  isWorkflowStepAutoRecoverable,
  MAX_CONSECUTIVE_STEP_RECOVERIES,
  WORKFLOW_COMPACTION_RETRY_DELIVERIES,
  WORKFLOW_RETRY_DELIVERIES_PER_RECOVERY,
  WORKFLOW_STEP_RECOVERY_BACKOFF_SECONDS,
} from "@/lib/chat/recoverable-step-error";

import { getRun } from "workflow/api";
import {
  isGatewayImageGenerationEnabled,
  isGatewayImageMigrationRequested,
} from "@/lib/media/image-catalog";
import { isImageGenerationConfigured } from "@/lib/media/generate-image";
import { sanitizeFailedImageToolHistory } from "@/lib/media/sanitize-image-history";
import { assistantFileLinkPrompt } from "@/lib/assistant-file-links";
import {
  addLanguageModelUsage,
  reconcileAggregateCacheUsage,
} from "./usage-utils";
import { enrichUsageWithProviderCache } from "@/lib/chat/usage-extract";
import {
  isSdkStepReceiptCollection,
  projectSdkStepReceipt,
  readManagedGatewayRouteEvidence,
} from "@/lib/chat/sdk-step-receipt";
import { estimateStepCost } from "./gateway-metadata";
import {
  type PermissionMode,
  prepareTurnBootstrapStep,
} from "./chat-batch-steps";
import {
  boundStepModelMessagesForSerialization,
  DEFAULT_SEGMENT_MAX_STEPS,
  MAX_SEGMENT_SERIALIZED_BYTES,
  measureUtf8JsonBytes,
  hasMediaPayload,
  STEP_PAYLOAD_STRICT_THRESHOLD_BYTES,
} from "./step-payload-trim";
import {
  canChainQueuedUserTurn,
  classifyTurnCompletion,
  hasUnsettledToolParts,
  resolveTerminalTelemetryRetryStopCause,
  resolveWorkflowStopCause,
  type TurnCompletionOutcome,
  type WorkflowStopCause,
  type WorkflowTelemetrySnapshot,
  WorkflowTelemetryTracker,
} from "./workflow-telemetry-tracker";
import {
  applySpendToBudgets,
  buildSubagentBillingReference,
  buildSubagentBudgetGuard,
  computeRealtimeSpendCap,
  estimateNextStepInputTokens,
  estimateSerializedPromptGrowth,
  estimateCachedInputTokens,
  estimateMillionOutputCostForContext,
} from "@/lib/chat/realtime-spend-cap";
import { createCoalescingStreamWriter } from "@/lib/chat/coalescing-stream-writer";
import { createMidStepCheckpointWriter } from "@/lib/chat/mid-step-checkpoint-writer";
import { buildOtherFinishDiagnostic } from "@/lib/chat/other-finish-diagnostics";
import {
  delayUntilAbort as delay,
  waitWithinDeadline,
} from "@/lib/chat/monitor-deadline";
import { startStepPhaseDiagnostics } from "@/lib/chat/step-phase-diagnostics";
import {
  settleStreamMetadata,
  StreamMetadataUnconfirmedError,
} from "@/lib/chat/stream-metadata-deadline";
import type {
  WebAgentCommitData,
  WebAgentCommitDataPart,
  WebAgentMessageMetadata,
  WebAgentPrData,
  WebAgentPrDataPart,
  WebAgentStepCostBreakdown,
  WebAgentStepFinishMetadata,
  WebAgentUIMessage,
} from "@/app/types";
import {
  cancelWorkflowRunStep,
  claimActiveStream,
  closeStream,
  clearActiveStream,
  finalizeAbortedChatStep,
  settleManagedReviewClosureStep,
  releaseUserBillingTurnStep,
  reconcileSessionStatusStep,
  hasAutoCommitChangesStep,
  kickSandboxLifecycleStep,
  persistFinalAssistantMessage,
  persistUnconfirmedAssistantFailureStep,
  normalizeStoredChatMessage,
  persistAssistantMessage,
  persistAssistantMessageInternal,
  persistAssistantMessageWithToolResults,
  persistSandboxState,
  persistUserMessage,
  recordWorkflowUsage,
  backupSessionWorkspaceStep,
  refreshDiffCache,
  refreshLifecycleActivity,
  runAutoCommitStep,
  runAutoCreatePrStep,
  continueAgentWorkflowSegmentStep,
  finalizeAutomationOrPrReviewRunStep,
  notifyBackgroundTaskCompletedStep,
  notifyChatFailedStep,
  loadContinuationMessagesStep,
  runPostTurnPluginsStep,
  sendFinish,
  startNextQueuedWorkflowStep,
} from "./chat-post-finish";
import { dedupeMessageReasoning } from "@/lib/chat/dedupe-message-reasoning";
import {
  createSyntheticTerminalTextReceipt,
  syntheticTerminalTextPart,
  syntheticTerminalProviderMetadata,
  stripSyntheticTerminalProviderMetadata,
  type SyntheticTerminalTextReceipt,
} from "@/lib/chat/synthetic-terminal-text";
import { canonicalizeMessageParts } from "@/lib/chat/canonicalize-key-order";
import { sanitizeMessageToolInputs } from "@/lib/chat/sanitize-tool-inputs";
import {
  type ChatErrorCategory,
  classifyChatError,
  isFriendlyChatErrorText,
  serializeErrorForDiagnostics,
  formatActionableToolStreamError,
  toFriendlyChatErrorText,
  toSafeChatError,
  CONTINUATION_CHECKPOINT_UNCONFIRMED,
  MODEL_PRICING_UNAVAILABLE_NOTICE,
} from "@/lib/chat/friendly-error";
import {
  sanitizeSelectedModelIdForSession,
  sanitizeUserPreferencesForSession,
} from "@/lib/model-access";
import { type AvailableModel, estimateModelUsageCost } from "@/lib/models";
import type { Session as AuthSession } from "@/lib/session/types";
import type {
  WorkflowRunStatus,
  WorkflowRunStepTiming,
} from "@/lib/db/workflow-runs";
import {
  type PendingImageAttachment,
  planWorkspaceImageReferences,
  type WorkspaceImageReference,
  resolveChatSandboxRuntime,
} from "./chat-sandbox-runtime";
import {
  buildEmergencyCompactionHistory,
  compactAndCheckpointStep,
  stripDanglingToolCalls,
} from "./chat-compaction";
import {
  createSandboxCheckpointStep,
  deleteSandboxCheckpointStep,
  getSandboxEnvStep,
  getSandboxLogsStep,
  killSandboxProcessStep,
  listSandboxCheckpointsStep,
  listSandboxProcessesStep,
  restoreSandboxCheckpointStep,
  serveSandboxStep,
  setSandboxEnvStep,
  stopServeSandboxStep,
} from "./chat-sandbox-control";

type AuthSessionContext = Pick<AuthSession, "authProvider" | "user"> | null;

type Options = {
  messages: WebAgentUIMessage[];
  chatId: string;
  sessionId: string;
  userId: string;
  requestUrl: string;
  authSession: AuthSessionContext;
  selectedModelId?: string;
  modelId?: string;
  overrideModelId?: string | null;
  overrideReasoningEffort?: string | null;
  teamRoleModels?: Record<string, string>;
  agentOptions?: Omit<
    OpenAgentCallOptions,
    "sandbox" | "skills" | "preparedContextGuard" | "onModelStreamError"
  >;
  assistantId?: string;
  inputMessagesPersisted?: boolean;
  /** Internal dormant direct-ingress sequencing marker, never a client field. */
  startupPreflightOrdering?: "owner-first-v1";
  isContinuationSegment?: boolean;
  previousWorkflowRunId?: string;
  /** Server-owned exact original user identity carried across segment handoffs. */
  continuationOriginUserId?: string;
  continuationOriginPolicy?: ContinuationOriginPolicy;
  segmentHandoffIntentId?: string;
  continuationModelProjection?: ContinuationModelProjection;
  turnStartedAt?: number;
  originTurnStartedAt?: number;
  autoContinueCount?: number;
  stepOffset?: number;
  segmentMaxSteps?: number;
  segmentMaxDurationMs?: number;
  maxSteps?: number;
  autoCommitEnabled?: boolean;
  autoCreatePrEnabled?: boolean;
  unattended?: boolean;
  sandboxFreeOnly?: boolean;
  readOnlyGithub?: boolean;
  automationId?: string;
  automationRunId?: string;
  /** Internal staged scheduler launch only; never accepted from chat clients. */
  managedOccurrenceLaunch?: ManagedOccurrenceLaunch;
  prReviewRunId?: string;
  managedReviewOriginRunId?: string;
  isMentionCustomTask?: boolean;
  maxTurnSpendCents?: number;
  /** Internal server-owned continuation inputs, never supplied by a chat client. */
  modelCreditTariff?: string;
  billedTurnSpendMicros?: number;
};

/**
 * Returned (never thrown) when a rolling usage window or the credit
 * balance is already exhausted.
 *
 * Throwing here made the Workflow SDK retry a deterministic gate three
 * times, bubble a FatalError, and kill the process with an unhandled
 * rejection (`Node.js process exited with exit status: 128`, seen in the
 * production log) -- and the run was marked failed even though the user
 * had already received an accurate reply. A full window is still full on
 * every retry, so there is nothing to retry: deliver the notice as the
 * assistant's reply and complete the run normally.
 */
type UsageBlocked = {
  blockedNotice: string;
  blockedCode?: NonNullable<WebAgentUIMessage["metadata"]>["turnErrorCode"];
};

type AutoDecisionObservation =
  import("@/lib/model-routing/auto-observation").AutoDecisionObservation;

type ChatModelRuntime = {
  autoDecisionObservation?: AutoDecisionObservation;
  snapPilotState?: import("@/lib/model-routing/snap-decision").ShadowState;
  selectedModelId: string;
  modelId: string;
  agentOptions: Omit<
    OpenAgentCallOptions,
    "sandbox" | "skills" | "preparedContextGuard" | "onModelStreamError"
  >;
  autoCommitEnabled: boolean;
  autoCreatePrEnabled: boolean;
  /** From user_preferences -- see hasGuidedFrontendWorkflowTrigger below
   * for the other (per-turn, phrase-based) way this can turn on. */
  guidedFrontendWorkflowEnabled: boolean;
  /** This turn's credit balance (cents) at the moment the turn started --
   * threaded into runAgentStep so it can decrement it in real time after
   * every model step and abort mid-turn on exhaustion. See the block
   * above that computes it for why admins get a value too. */
  startingBalanceCents: number;
  /** Remaining allowance of the tightest Entry-plan usage window at
   * turn start (5h/weekly/monthly), enforced mid-turn via its own
   * in-memory counter -- null when the plan has no windows. Applies to
   * admins too (owner request 2026-09-15: the admin account on the
   * Entry plan behaves like a normal subscriber for windows). */
  windowBudgetCents: number | null;
  /** True for non-admins -- controls whether runAgentStep is allowed to
   * abort the stream when the running balance hits zero. Admins are
   * still billed (see runAgentStep) but never blocked. */
  enforceCreditBlock: boolean;
  modelCreditTariff: string;
  workflowRunLimits?: import("@/lib/billing/sandbox-limits").WorkflowRunPlanLimits;
};

type Writable = WritableStream<UIMessageChunk>;

function attachLiveModelContextWindow(
  selection: OpenAgentCallOptions["model"],
  catalog: AvailableModel[],
): OpenAgentCallOptions["model"] {
  if (!selection) {
    return selection;
  }

  const modelId = typeof selection === "string" ? selection : selection.id;
  const match = catalog.find((model) => model.id === modelId);
  const contextWindow = match?.context_window;
  const maxOutputTokens = match?.max_output_tokens;
  const compactionThreshold = match?.compaction_threshold;

  const base =
    typeof selection === "string" ? { id: selection } : { ...selection };

  return {
    ...base,
    ...(match?.protocols !== undefined
      ? { gatewayProtocols: match.protocols }
      : {}),
    ...(match?.owned_by !== undefined
      ? { gatewayOwnedBy: match.owned_by }
      : {}),
    ...(typeof contextWindow === "number" && contextWindow > 0
      ? { contextWindow }
      : {}),
    ...(typeof maxOutputTokens === "number" && maxOutputTokens > 0
      ? { maxOutputTokens }
      : {}),
    ...(typeof compactionThreshold === "number" && compactionThreshold > 0
      ? { compactionThreshold }
      : {}),
  };
}

// The `github.commitAndPush` closure below captures live runtime state
// (sandbox connections, DB handles) and cannot cross a workflow-step
// serialization boundary -- Workflow SDK only serializes plain data
// (see workflow-sdk.dev/docs/foundations/serialization), not functions.
// Passing a closure as a step argument works fine until the workflow
// actually needs to durably suspend/resume mid-turn, at which point
// serializing that argument throws a SerializationError and silently
// kills the run (the chat then "thinks" forever with no error surfaced).
// So we thread only serializable data across the boundary here, and
// rebuild the real `commitAndPush` closure *inside* runAgentStep (which
// is already a step function with full Node/DB access).
type SerializableGithubContext = {
  hasRepo: boolean;
  repoOwner?: string;
  repoName?: string;
  readOnly?: boolean;
};
// Same reasoning as SerializableGithubContext above -- `vercel.run` is a
// closure and can't cross the workflow-to-step serialization boundary,
// so only the plain `connected` flag travels with the workflow; the real
// closure is rebuilt inside runAgentStep, right next to `commitAndPush`.
type SerializableVercelContext = {
  connected: boolean;
};
/**
 * Plain-data stand-in for `SandboxControlContext`.
 *
 * The real context is seven closures. PR #13 put them straight into
 * `agentOptions`, which is passed to `runAgentStep` as a STEP ARGUMENT --
 * and functions cannot cross that boundary (see the
 * SerializableGithubContext note above). The result was the production
 * failure "Serialization failed / context step arguments / problematicValue
 * undefined", a non-retryable USER_ERROR that killed the run on the first
 * mid-turn suspension.
 *
 * Only the session id travels; `runAgentStep` rebuilds the closures inside
 * the step, exactly like `github.commitAndPush` and `vercel.run`.
 */
type SerializableSandboxControlContext = {
  sessionId: string;
};

type WorkflowAgentOptions = Omit<
  OpenAgentCallOptions,
  | "github"
  | "vercel"
  | "sandboxControl"
  | "automationMemory"
  | "preparedContextGuard"
  | "onReviewSubmission"
  | "onModelStreamError"
> & {
  github?: SerializableGithubContext;
  vercel?: SerializableVercelContext;
  sandboxControl?: SerializableSandboxControlContext;
  automationId?: string;
  managedReviewScope?: import("@/lib/db/pr-review-closure").ManagedReviewRunScope;
  maxTurnSpendCents?: number;
  spendInputGrowthBytes?: number;
  workspaceImages?: WorkspaceImageReference[];
  /** Explicit caller override; when omitted, runAgentStep resolves live permissionMode from DB. */
  permissionModeOverride?: PermissionMode;
  continuationCandidate?: {
    fingerprint: string;
    modelMessages: ModelMessage[];
  };
};

/**
 * Context Management & Vision Token Optimization:
 * Across multi-step agent turns, prior tool execution results (specifically
 * visual screenshots or image reads) accumulate in modelMessages as large
 * base64 payloads. Without compaction, every subsequent step re-transmits all
 * previous images in full base64, multiplying vision token expenditure by 5x-10x.
 *
 * This function preserves full fidelity (file-data base64) for the most recent
 * visual image read, and compacts older historical images in the turn history
 * to a lightweight token placeholder. If the model ever needs to inspect an
 * older image again, it can re-read it via the `read` tool.
 */
function compactImageVisionContext(messages: ModelMessage[]): ModelMessage[] {
  let latestMsgIdx = -1;
  let latestPartIdx = -1;
  let latestSubIdx = -1;

  for (let m = messages.length - 1; m >= 0; m--) {
    const msg = messages[m];
    if (msg?.role === "tool" && Array.isArray(msg.content)) {
      for (let p = msg.content.length - 1; p >= 0; p--) {
        const part = msg.content[p];
        const partObj = part as unknown as {
          type?: string;
          content?: unknown[];
        };
        if (
          partObj &&
          typeof partObj === "object" &&
          partObj.type === "tool-result" &&
          Array.isArray(partObj.content)
        ) {
          const contentList = partObj.content;
          for (let s = contentList.length - 1; s >= 0; s--) {
            const sub = contentList[s] as unknown as { type?: string };
            if (sub && typeof sub === "object" && sub.type === "file-data") {
              latestMsgIdx = m;
              latestPartIdx = p;
              latestSubIdx = s;
              break;
            }
          }
        }
        if (latestMsgIdx !== -1) break;
      }
    }
    if (latestMsgIdx !== -1) break;
  }

  if (latestMsgIdx === -1) {
    return messages;
  }

  return messages.map((msg, mIdx) => {
    if (msg.role !== "tool" || !Array.isArray(msg.content)) {
      return msg;
    }

    let mutatedMsg = false;
    const newContent = msg.content.map((part, pIdx) => {
      const partObj = part as unknown as { type?: string; content?: unknown[] };
      if (
        partObj &&
        typeof partObj === "object" &&
        partObj.type === "tool-result" &&
        Array.isArray(partObj.content)
      ) {
        let mutatedPart = false;
        const toolContent = partObj.content;
        const compacted = toolContent.map((sub, sIdx) => {
          const subObj = sub as unknown as { type?: string };
          if (
            subObj &&
            typeof subObj === "object" &&
            subObj.type === "file-data"
          ) {
            if (
              mIdx === latestMsgIdx &&
              pIdx === latestPartIdx &&
              sIdx === latestSubIdx
            ) {
              return sub;
            }
            mutatedPart = true;
            return {
              type: "text" as const,
              text: "[Image visual pixels previously inspected by model — omitted from turn history to optimize vision context. If re-inspection is needed, re-read the file with the read tool]",
            };
          }
          return sub;
        });

        if (mutatedPart) {
          mutatedMsg = true;
          return { ...part, content: compacted };
        }
      }
      return part;
    });

    return mutatedMsg ? { ...msg, content: newContent } : msg;
  });
}

const shouldPauseForToolInteraction = (parts: WebAgentUIMessage["parts"]) =>
  parts.some((part) => {
    if (!isToolUIPart(part)) return false;
    if (
      part.state === "input-available" ||
      part.state === "approval-requested"
    ) {
      return true;
    }
    if (
      part.state === "output-available" &&
      typeof part.output === "object" &&
      part.output !== null
    ) {
      const rawOut = part.output as Record<string, unknown>;
      const unwrappedOut =
        typeof rawOut.result === "object" &&
        rawOut.result !== null &&
        !Array.isArray(rawOut.result)
          ? (rawOut.result as Record<string, unknown>)
          : rawOut;
      // Pause like ask_user_question when Composio emits a Connect Link so
      // the user can authorize or deny and return to the chat cleanly.
      if (
        (typeof unwrappedOut.connectLinkUrl === "string" &&
          unwrappedOut.connectLinkUrl.length > 0 &&
          unwrappedOut.isConnected !== true) ||
        unwrappedOut.status === "awaiting_credentials"
      ) {
        return true;
      }
    }
    return false;
  });

const DIFF_REFRESHING_TOOL_TYPES = new Set([
  "tool-write",
  "tool-edit",
  "tool-bash",
]);

function shouldRefreshDiffCacheForParts(
  parts: WebAgentUIMessage["parts"],
): boolean {
  return parts.some(
    (part) =>
      isToolUIPart(part) &&
      DIFF_REFRESHING_TOOL_TYPES.has(part.type) &&
      (part.state === "output-available" || part.state === "output-error"),
  );
}

// Owner decision (2026-08-12): image attachments are never re-sent to the
// model as raw multimodal content. Instead they're written once into the
// session's sandbox (see persistImageAttachmentsToSandbox) and the model
// only ever sees the resulting file path -- nothing else, no caption, no
// restated filename. The agent already has `read`/`bash` tools to look at
// the file itself if it's relevant to the turn.
function isUserDataImage(
  message: WebAgentUIMessage,
  part: WebAgentUIMessage["parts"][number],
): part is Extract<WebAgentUIMessage["parts"][number], { type: "file" }> {
  return (
    message.role === "user" &&
    part.type === "file" &&
    part.mediaType.startsWith("image/") &&
    part.url.startsWith(`data:${part.mediaType};base64,`)
  );
}
function extractPendingImageAttachments(
  messages: WebAgentUIMessage[],
): PendingImageAttachment[] {
  return messages.flatMap((message) =>
    message.parts.flatMap((part) =>
      isUserDataImage(message, part)
        ? [
            {
              messageId: message.id,
              mediaType: part.mediaType,
              dataUrl: part.url,
            },
          ]
        : [],
    ),
  );
}
function replaceImageAttachmentsWithPaths(
  messages: WebAgentUIMessage[],
  refs: WorkspaceImageReference[],
  directLatest: boolean,
): WebAgentUIMessage[] {
  let index = 0;
  const latest = messages.findLast((message) => message.role === "user")?.id;
  return messages.map((message) => ({
    ...message,
    parts: message.parts.flatMap<WebAgentUIMessage["parts"][number]>((part) => {
      if (!isUserDataImage(message, part)) return [part];
      const ref = refs[index++];
      if (!ref) return [part];
      const reference = {
        type: "text" as const,
        text: `Chat attachment reference (not a workspace file until explicitly staged): ${ref.path}`,
      };
      return directLatest && message.id === latest
        ? [part, reference]
        : [reference];
    }),
  }));
}

const convertMessages = async (
  messages: WebAgentUIMessage[],
): Promise<ModelMessage[]> => {
  "use step";
  const [{ convertToModelMessages, pruneMessages }, { webAgent }] =
    await Promise.all([import("ai"), import("@/app/config")]);
  const dedupedMessages = messages
    .map(dedupeMessageReasoning)
    .map(canonicalizeMessageParts)
    .map(sanitizeMessageToolInputs)
    .map(sanitizeFailedImageToolHistory)
    .map((msg) => {
      if (msg.role !== "assistant" || !Array.isArray(msg.parts)) {
        return msg;
      }
      const cleanedParts = msg.parts.filter(
        (part) =>
          !(
            part.type === "text" &&
            typeof part.text === "string" &&
            isFriendlyChatErrorText(part.text)
          ),
      );
      const modelParts = cleanedParts.map(
        stripSyntheticTerminalProviderMetadata,
      );
      return modelParts.length === msg.parts.length &&
        modelParts.every((part, index) => part === msg.parts[index])
        ? msg
        : { ...msg, parts: modelParts };
    });
  const modelMessages = await convertToModelMessages<WebAgentUIMessage>(
    dedupedMessages,
    {
      ignoreIncompleteToolCalls: true,
      tools: webAgent.tools,
      convertDataPart: (part) => {
        if (part.type === "data-snippet") {
          const { filename, content } = part.data;
          return {
            type: "text",
            text: JSON.stringify({ type: "snippet", filename, content }),
          };
        }
        return undefined;
      },
    },
  );

  const pruned = withoutUndefined(
    pruneMessages({
      messages: modelMessages,
      reasoning: "before-last-message",
      emptyMessages: "remove",
    }),
  );
  // `convertToModelMessages({ ignoreIncompleteToolCalls: true })` still leaves
  // unanswered `approval-requested` parts as dangling `tool-call`s without a
  // matching `tool-result` or `tool-approval-response`, which causes Step 1 of
  // every subsequent turn to fail with AI_MissingToolResultsError before retry.
  stripDanglingToolCalls(pruned);

  // Strict OpenAI-compatible providers (including DeepSeek) reject or return
  // empty streams (AI_NoOutputGeneratedError) when a `tool` result message is
  // followed directly by a `user` message with no intervening `assistant` turn
  // (which happens when a previous run stopped right after a tool call).
  const normalized: ModelMessage[] = [];
  for (let i = 0; i < pruned.length; i++) {
    const msg = pruned[i];
    if (!msg) continue;
    normalized.push(msg);
    const next = pruned[i + 1];
    if (msg.role === "tool" && next?.role === "user") {
      normalized.push({
        role: "assistant",
        content: "[Previous turn ended after tool execution.]",
      });
    }
  }
  return normalized;
};

function countToolResultsInModelMessages(messages: ModelMessage[]): number {
  let count = 0;
  for (const msg of messages) {
    if (msg.role === "tool" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (
          part &&
          typeof part === "object" &&
          (part as { type?: unknown }).type === "tool-result"
        ) {
          count += 1;
        }
      }
    }
  }
  return count;
}

function appendTurnDirectiveToUserMessage(
  messages: ModelMessage[],
  directiveText: string,
): ModelMessage[] {
  const trimmed = directiveText.trim();
  if (!trimmed) {
    return messages;
  }
  const suffix = `\n\n<turn-directive>\n${trimmed}\n</turn-directive>`;
  const next = [...messages];
  for (let i = next.length - 1; i >= 0; i--) {
    const msg = next[i];
    if (!msg || msg.role !== "user") continue;
    if (typeof msg.content === "string") {
      next[i] = {
        ...msg,
        content: `${msg.content}${suffix}`,
      };
      return next;
    }
    if (Array.isArray(msg.content)) {
      next[i] = {
        ...msg,
        content: [...msg.content, { type: "text", text: suffix }],
      };
      return next;
    }
  }
  next.push({
    role: "user",
    content: [
      { type: "text", text: `<turn-directive>\n${trimmed}\n</turn-directive>` },
    ],
  });
  return next;
}

// Owner decision (2026-08-12): permission mode (ask / autoAccept /
// fullAccess) must be changeable "anytime, per model turn" -- not frozen
// for the whole assistant response the way it used to be. The multi-step
// tool-calling loop below drives one agent step per loop iteration, so we
// re-read the live value fresh before every single step instead of baking
// it into `agentOptions` once before the loop starts. That way a mode
// change made mid-turn (while the agent is still working through tool
// calls) takes effect on the very next step, not just on the next chat
// message.
// Live permission mode resolution is now consolidated inside prepareStepChecksStep.

async function resolveChatModelRuntime(params: {
  userId: string;
  sessionId: string;
  chatId: string;
  requestUrl: string;
  authSession: AuthSessionContext;
  workflowRunId: string;
  overrideModelId?: string | null;
  overrideReasoningEffort?: string | null;
  teamRoleModels?: Record<string, string>;
  latestPromptText?: string;
  observeInitialAutoDecision?: true;
  allowNativeSnapPilot?: true;
  modelCreditTariff?: string;
  legacyContinuation?: boolean;
  /** Concrete selection from the server-owned previous segment, never from
   * the chat request. Re-admission may reject it but must not reroute it. */
  continuationModel?: { modelId: string; selectedModelId?: string };
}): Promise<ChatModelRuntime | UsageBlocked> {
  "use step";

  // Dynamic import (not a static top-of-file import) is required here:
  // model-selection.ts transitively touches the drizzle db client
  // ("postgres", a Node built-in) via lib/model-availability.ts's admin
  // kill-switch check, and the Workflow SDK's bundler pulls in a
  // statically-imported function's *entire* module graph into the
  // restricted "use workflow" bundle even when it's only ever called
  // from this "use step" function -- same reasoning as
  // performAgentCommitAndPush/checkVercelConnectedStep/etc. above.
  const {
    resolveChatModelSelection,
    resolveExactChatModelSelection,
    resolveLiveModelId,
  } = await import("../api/chat/_lib/model-selection");

  const [sessions, chats, prefs] = await Promise.all([
    import("@/lib/db/sessions"),
    import("@/lib/db/sessions"),
    import("@/lib/db/user-preferences"),
  ]);
  const [sessionRecord, chat, rawPreferences] = await Promise.all([
    // Model/entitlement resolution never consumes repository diff contents.
    sessions.getSessionById(params.sessionId, { omitCachedDiff: true }),
    chats.getChatById(params.chatId),
    prefs.getUserPreferences(params.userId).catch((error) => {
      console.error("Failed to load user preferences:", error);
      return null;
    }),
  ]);

  if (!sessionRecord) {
    throw new Error("Session not found");
  }
  if (sessionRecord.userId !== params.userId) {
    throw new Error("Unauthorized");
  }
  if (!chat || chat.sessionId !== params.sessionId) {
    throw new Error("Chat not found");
  }

  // Free-tier admin kill switch: checked once here, and re-polled by
  // startStopMonitor for the duration of the turn (see that function) so
  // an admin flipping the switch mid-response aborts the stream within
  // one poll tick instead of only blocking the *next* turn. Dynamic
  // imports here for the same reason as resolveChatModelSelection above --
  // both transitively touch the drizzle db client, which the Workflow
  // SDK bundler would otherwise pull into the restricted "use workflow"
  // graph via this "use step" function's static imports.
  const { isUserAdmin } = await import("@/lib/db/users");
  const isAdminUser = await isUserAdmin(params.userId);

  const preferences = rawPreferences
    ? sanitizeUserPreferencesForSession(
        rawPreferences,
        params.authSession,
        params.requestUrl,
      )
    : null;
  const requestedModelId = params.continuationModel
    ? (params.continuationModel.selectedModelId ??
      params.continuationModel.modelId)
    : (params.overrideModelId ?? chat.modelId);
  const requestedReasoningEffort =
    params.overrideReasoningEffort !== undefined
      ? params.overrideReasoningEffort
      : chat.reasoningEffort;
  let selectedModelId =
    sanitizeSelectedModelIdForSession(
      requestedModelId,
      params.authSession,
      params.requestUrl,
    ) ??
    requestedModelId ??
    null;

  // Per-user plan gating (billing): Free plan is hard-restricted to
  // FREE_PLAN_MODEL_ID and hard-blocks once its trial credit is spent
  // (reusing the exact same free-tier-gate error marker/composer-lock UI
  // as the admin kill-switch above). Soft-cutoff (silently downgrading a
  // depleted paid account to a cheap fallback model) was REMOVED per
  // owner instruction on 2026-08-17 -- every plan now hard-blocks the
  // instant its balance hits zero instead of quietly swapping models.
  // Admins are exempt from the block (checked above), same as the
  // free-tier kill switch -- but their spend is still tracked (see
  // startingBalanceCents below, threaded into runAgentStep for
  // real-time per-step debiting during the turn).
  //
  // `startingBalanceCents` is fetched here (once per turn) and passed
  // out so runAgentStep can decrement it after every model step and
  // abort mid-turn the instant it goes to zero, instead of only
  // discovering the overspend in one lump sum after the whole turn
  // finishes (see the old chat-post-finish.ts behavior this replaces).
  let snapPilotCandidate = false;
  if (
    params.observeInitialAutoDecision &&
    params.allowNativeSnapPilot &&
    selectedModelId === "auto" &&
    isAdminUser &&
    sessionRecord.kind === "interactive" &&
    process.env.ENTRY_SNAP_RUNTIME_ENABLED === "1"
  ) {
    try {
      const { getSnapPilotConfig } =
        await import("@/lib/model-routing/snap-runtime-config");
      const config = getSnapPilotConfig();
      if (config?.ownerId === params.userId) {
        const { getSnapPilotConsent } =
          await import("@/lib/model-routing/snap-runtime-store");
        snapPilotCandidate = await getSnapPilotConsent(params.userId);
      }
    } catch {
      // Consent or optional shadow instrumentation unavailable: baseline only.
    }
  }
  let startingBalanceCents = 0;
  let windowBudgetCents: number | null = null;
  let autoDecisionWindows: Parameters<
    typeof import("@/lib/model-routing/snap-decision").makeShadowState
  >[0]["windows"];
  let planUsageWindows: PlanUsageWindows | null = null;
  let freeAllowedModelIds: string[] | null = null;
  let resolvedPlanId: string | null = null;
  if (!isAdminUser) {
    const { enforcePlanExpiry } = await import("@/lib/billing/credit-ledger");
    const { getPlanDefinition } = await import("@/lib/billing/plans");
    const { checkAndAdmitConcurrentTurn } =
      await import("@/lib/billing/turn-concurrency");

    // OWN expiry enforcement (owner 2026-09-15: don't rely on
    // Paystack): if the paid plan's last renewal is older than the
    // 1-calendar-month billing cycle, this downgrades to Free RIGHT HERE and returns the
    // updated state -- the turn below then runs as a Free user. No
    // webhook delivery involved; it cannot be missed.
    const billingState = await enforcePlanExpiry(params.userId);
    const plan = getPlanDefinition(billingState?.plan);
    const managedFeature =
      sessionRecord.kind === "automation"
        ? "automations"
        : sessionRecord.kind === "pr_review"
          ? "prReviews"
          : null;
    if (managedFeature) {
      const { evaluateManagedFeatureAccess } =
        await import("@/lib/billing/managed-feature-access");
      const access = evaluateManagedFeatureAccess({
        feature: managedFeature,
        plan: plan.id,
        billingCycleAnchor: billingState?.billingCycleAnchor,
      });
      if (!access.allowed)
        return { blockedCode: "SETUP_BLOCKED", blockedNotice: access.reason };
    }
    resolvedPlanId = plan.id;
    planUsageWindows = plan.usageWindows ?? null;
    const balanceCents = billingState?.creditBalanceCents ?? 0;
    startingBalanceCents = balanceCents;

    // Sandbox-aware concurrent turn admission: chats sharing the same session
    // (forks/child chats), the same project (repo/folder), or a shared-VM plan
    // reuse one sandbox and run concurrently. Distinct sandboxes are bounded by
    // the plan's `maxConcurrentActiveVms`. Live Postgres balance sync inside
    // `recordDebit` prevents concurrent double-spend without blocking parallel
    // chats.
    const concurrency = await checkAndAdmitConcurrentTurn({
      userId: params.userId,
      chatId: params.chatId,
      sessionId: params.sessionId,
      workflowRunId: params.workflowRunId,
      planId: plan.id,
      isAdmin: false,
    });
    if (!concurrency.allowed && concurrency.code !== "SANDBOX_LIMIT_REACHED") {
      return {
        blockedNotice: concurrency.reason,
        blockedCode: concurrency.code,
      };
    }

    const { evaluateFreeTierCapacity, evaluateNonAdminModelCredit } =
      await import("@/lib/billing/model-credit-eligibility");

    // Free tier capacity gate: only applies to users on the free plan!
    // Paid subscribers (Plus, Entry, Pro, Max) must NEVER be locked out
    // when an admin toggles off the Free tier.
    if (plan.id === "free") {
      const { getFreeTierGateStatus } =
        await import("@/lib/db/platform-settings");
      const gate = await getFreeTierGateStatus();
      const capacityBlock = evaluateFreeTierCapacity(gate);
      if (capacityBlock) return capacityBlock;

      const {
        countUserMessagesLast24Hours,
        evaluatePersistedFreeDailyAllowance,
      } = await import("@/lib/billing/free-daily-limit");
      const dailyCount = await countUserMessagesLast24Hours(params.userId);
      const dailyBlock = evaluatePersistedFreeDailyAllowance(dailyCount);
      if (dailyBlock) return dailyBlock;
    }

    const { getFreeTierModelId, parseAdminFreeTierModels } =
      await import("@/lib/db/platform-settings");
    const adminFreeTierModel = await getFreeTierModelId();
    const freeModelConfig = parseAdminFreeTierModels(adminFreeTierModel);

    const modelCredit = evaluateNonAdminModelCredit({
      modelAccess: plan.modelAccess,
      selectedModelId,
      freeModelConfig,
      balanceCents,
    });
    // Returned, not thrown -- see UsageBlocked above. Preserve gating order:
    // requested-model access before positive balance, then paid pacing.
    if ("blockedCode" in modelCredit) return modelCredit;
    selectedModelId = modelCredit.selectedModelId;
    freeAllowedModelIds = modelCredit.freeAllowedModelIds;
  } else {
    const { enforcePlanExpiry } = await import("@/lib/billing/credit-ledger");
    const { getPlanDefinition } = await import("@/lib/billing/plans");
    const { checkAndAdmitConcurrentTurn } =
      await import("@/lib/billing/turn-concurrency");
    const billingState = await enforcePlanExpiry(params.userId, {
      isAdmin: true,
    });
    const plan = getPlanDefinition(billingState?.plan);
    resolvedPlanId = plan.id;
    const concurrency = await checkAndAdmitConcurrentTurn({
      userId: params.userId,
      chatId: params.chatId,
      sessionId: params.sessionId,
      workflowRunId: params.workflowRunId,
      planId: plan.id,
      isAdmin: true,
    });
    // As with paid users, a distinct VM shortage is a tool-admission
    // constraint, not a reason to overwrite/terminate an admin's model turn.
    if (!concurrency.allowed && concurrency.code !== "SANDBOX_LIMIT_REACHED") {
      return {
        blockedNotice: concurrency.reason,
        blockedCode: concurrency.code,
      };
    }
    planUsageWindows = shouldApplyPlanWindows(isAdminUser)
      ? (plan.usageWindows ?? null)
      : null;
    startingBalanceCents = billingState?.creditBalanceCents ?? 0;
  }

  // Entry Windows (2026-09-15, shared gate): rolling or fixed 5-hour / weekly /
  // monthly usage pacing for plans that define windows. Verified admins
  // bypass plan pacing just like the live stop monitor.  Debits land
  // in credit_transactions as usage_debit rows in real time (see
  // runAgentStep), so this pre-turn sum is always complete. The
  // mid-turn budget below is a SEPARATE counter from the balance
  // budget, so a window trip and a balance trip are distinguishable
  // (refill-soon vs top-up wording) and an admin's balance privileges
  // don't accidentally re-enable a balance block they're exempt from.
  if (planUsageWindows) {
    const { getUsageWindowTotals, getUserCreditBreakdown } =
      await import("@/lib/billing/credit-ledger");
    const { evaluateModelCreditPacing } =
      await import("@/lib/billing/model-credit-pacing");
    const [totals, breakdown] = await Promise.all([
      getUsageWindowTotals(params.userId),
      getUserCreditBreakdown(params.userId).catch(() => null),
    ]);
    const pacing = evaluateModelCreditPacing(
      totals,
      planUsageWindows,
      breakdown?.purchasedCreditCents,
    );
    // Returned, not thrown -- see UsageBlocked above.
    if ("blockedCode" in pacing) return pacing;
    windowBudgetCents = pacing.windowBudgetCents;
    if (
      params.observeInitialAutoDecision &&
      (process.env.ENTRY_AUTO_OBSERVATION_ENABLED === "1" || snapPilotCandidate)
    ) {
      autoDecisionWindows = {
        fiveHour: [totals.last5HoursCents, planUsageWindows.fiveHourLimitCents],
        weekly: [totals.last7DaysCents, planUsageWindows.weeklyLimitCents],
        cycle: [totals.last30DaysCents, planUsageWindows.monthlyLimitCents],
      };
    }
  }
  const { getModelDealsConfig } =
    await import("@/lib/billing/model-deals-store");
  const { serializeModelCreditTariff } =
    await import("@/lib/billing/model-deals");
  const dealsConfig = await getModelDealsConfig().catch(() => null);
  if (!params.modelCreditTariff && !dealsConfig) {
    return {
      blockedCode: "SETUP_BLOCKED",
      blockedNotice:
        "Model credit rates are temporarily unavailable. Please try again.",
    };
  }
  const modelCreditTariff =
    params.modelCreditTariff ??
    serializeModelCreditTariff(
      resolvedPlanId,
      dealsConfig!,
      params.legacyContinuation,
    );
  let autoObservationCandidate:
    | Omit<AutoDecisionObservation, "admittedModelId" | "fallback">
    | undefined;
  let effectiveRequestedModelId = selectedModelId;
  let autoModeAllowed = true;
  if (selectedModelId === "auto" && !params.continuationModel) {
    const { getAutoModeEnabled } = await import("@/lib/db/platform-settings");
    autoModeAllowed = await getAutoModeEnabled().catch(() => true);
    if (autoModeAllowed) {
      const [
        {
          classifyPromptComplexityWithScaleDown,
          decideAutoRouteStep,
          isScaleDownConfigured,
        },
        { fetchAvailableLanguageModels },
      ] = await Promise.all([
        import("@entry-agents/agent"),
        import("@/lib/models-with-context"),
      ]);
      const [liveAvailableModels, classifiedComplexity] = await Promise.all([
        fetchAvailableLanguageModels().catch(() => []),
        isScaleDownConfigured() && params.latestPromptText
          ? classifyPromptComplexityWithScaleDown(params.latestPromptText, {
              timeoutMs: 2_000,
            }).catch(() => null)
          : Promise.resolve(null),
      ]);
      const autoDecision = decideAutoRouteStep({
        userPlan: isAdminUser ? "scale_monthly" : resolvedPlanId,
        promptText: params.latestPromptText ?? "",
        stepNumber: 0,
        consecutiveToolErrors: 0,
        config:
          dealsConfig?.autoRoute ??
          (await import("@/lib/billing/model-deals")).DEFAULT_AUTO_ROUTE_CONFIG,
        availableModels: liveAvailableModels,
        classifiedComplexity,
      });
      effectiveRequestedModelId = autoDecision.modelId || null;
      if (
        params.observeInitialAutoDecision &&
        process.env.ENTRY_AUTO_OBSERVATION_ENABLED === "1"
      ) {
        try {
          const { makeShadowState } =
            await import("@/lib/model-routing/snap-decision");
          autoObservationCandidate = {
            version: 1,
            source: "legacy-auto",
            snapStatus: "not_dispatched",
            features: makeShadowState({
              prompt: params.latestPromptText ?? "",
              balanceCents: startingBalanceCents,
              windows: autoDecisionWindows,
            }),
            classifier:
              classifiedComplexity === "fast"
                ? "scaledown-fast"
                : classifiedComplexity === "planner"
                  ? "scaledown-planner"
                  : "local",
            role: autoDecision.role,
            reason: autoDecision.reason as AutoDecisionObservation["reason"],
            proposedModelId: autoDecision.modelId || null,
            windowRestricted: windowBudgetCents !== null,
          };
        } catch {
          // Optional instrumentation must never prevent model admission.
        }
      }
    } else {
      effectiveRequestedModelId = null;
    }
  }

  const [mainModelSelection, requestedSubagentModelSelection] =
    await Promise.all([
      params.continuationModel
        ? resolveExactChatModelSelection({
            modelId: params.continuationModel.modelId,
            reasoningEffort: requestedReasoningEffort,
          })
        : resolveChatModelSelection({
            selectedModelId: effectiveRequestedModelId,
            reasoningEffort: requestedReasoningEffort,
            missingModelLabel: "Selected model",
          }),
      preferences?.defaultSubagentModelId
        ? resolveChatModelSelection({
            selectedModelId: sanitizeSelectedModelIdForSession(
              preferences.defaultSubagentModelId,
              params.authSession,
              params.requestUrl,
            ),
            missingModelLabel: "Subagent model",
          })
        : Promise.resolve(undefined),
    ]);

  if (!mainModelSelection) {
    return {
      blockedCode: "SETUP_BLOCKED",
      blockedNotice:
        "The model used for this turn is no longer available. Send a new message to continue with an available model.",
    };
  }
  let subagentModelSelection = requestedSubagentModelSelection;

  // Requested-model access is not proof of concrete provider eligibility:
  // disabled requests and Auto may resolve to another live gateway model.
  // Never silently upgrade a restricted Free user to an outside-list model.
  if (freeAllowedModelIds !== null) {
    const { evaluateResolvedFreeModelAccess } =
      await import("@/lib/billing/model-credit-eligibility");
    const blocked = evaluateResolvedFreeModelAccess(
      mainModelSelection.id,
      freeAllowedModelIds,
    );
    if (blocked) return blocked;
    // An old/default child preference must not bypass the concrete Free
    // gate. Omit it so the SDK falls back to the authorized main model.
    if (
      subagentModelSelection &&
      evaluateResolvedFreeModelAccess(
        subagentModelSelection.id,
        freeAllowedModelIds,
      )
    ) {
      subagentModelSelection = undefined;
    }
  }

  const allowedTeamRoles = new Set([
    "architect",
    "explorer",
    "executor",
    "design",
    "reviewer",
  ]);
  let resolvedTeamRoleModels: Record<string, string> | undefined;
  if (params.teamRoleModels && typeof params.teamRoleModels === "object") {
    const nextPins: Record<string, string> = {};
    for (const [role, rawPinnedId] of Object.entries(params.teamRoleModels)) {
      if (!allowedTeamRoles.has(role) || typeof rawPinnedId !== "string") {
        continue;
      }
      const trimmed = rawPinnedId.trim();
      if (!trimmed) continue;
      const sessionModelId = sanitizeSelectedModelIdForSession(
        trimmed,
        params.authSession,
        params.requestUrl,
      );
      if (!sessionModelId) continue;
      const liveCandidate = resolveLiveModelId
        ? await resolveLiveModelId(sessionModelId).catch(() => sessionModelId)
        : sessionModelId;
      const resolvedId = liveCandidate ?? mainModelSelection.id;
      nextPins[role] =
        freeAllowedModelIds && !freeAllowedModelIds.includes(resolvedId)
          ? mainModelSelection.id
          : resolvedId;
    }
    if (Object.keys(nextPins).length > 0) {
      resolvedTeamRoleModels = nextPins;
    }
  }

  // Auto-heal: if the model resolved to a different active gateway model
  // (e.g. chat was previously pinned to an unavailable free model),
  // persist the healed model to the chat row so it never fails again.
  // Preserve the explicit Auto choice for the opted-in shadow pilot as well;
  // ordinary users, disabled or revoked consent still follow normal healing.
  // Snap never changes the concrete model admitted for the turn.
  // Never overwrite an explicit "auto" selection while Auto mode is enabled.
  if (
    !params.continuationModel &&
    !params.overrideModelId &&
    (selectedModelId !== "auto" || (!autoModeAllowed && !snapPilotCandidate)) &&
    chat &&
    mainModelSelection.id !== chat.modelId
  ) {
    const { updateChat } = await import("@/lib/db/sessions");
    await updateChat(chat.id, { modelId: mainModelSelection.id }).catch(
      () => {},
    );
  }

  const autoCommitEnabled =
    (sessionRecord.autoCommitPushOverride ??
      preferences?.autoCommitPush ??
      false) &&
    Boolean(sessionRecord.repoOwner && sessionRecord.repoName);
  const autoCreatePrEnabled =
    autoCommitEnabled &&
    (sessionRecord.autoCreatePrOverride ?? preferences?.autoCreatePr ?? false);
  // Permission mode: session-level override wins, otherwise fall back to
  // the user's default preference, otherwise "ask". See
  // packages/agent/open-agent.ts (experimental_context.permissionMode)
  // and tools/{bash,read,write,fetch}.ts for what each mode actually
  // gates.
  const permissionMode: "ask" | "autoAccept" | "fullAccess" =
    sessionRecord.permissionModeOverride ??
    preferences?.defaultPermissionMode ??
    "ask";

  // `customInstructions`, `startingBalanceCents` and `windowBudgetCents` are
  // all optional and genuinely can be undefined here -- strip them so this
  // step's return value stays serializable.
  let autoDecisionObservation: AutoDecisionObservation | null = null;
  if (autoObservationCandidate) {
    try {
      autoDecisionObservation = (
        await import("@/lib/model-routing/auto-observation")
      ).sanitizeAutoDecisionObservation({
        ...autoObservationCandidate,
        admittedModelId: mainModelSelection.id,
        fallback:
          autoObservationCandidate.proposedModelId !== mainModelSelection.id,
      });
    } catch {
      // Optional instrumentation must never prevent model admission.
    }
  }
  let snapPilotState: ChatModelRuntime["snapPilotState"];
  if (snapPilotCandidate) {
    try {
      const { makeShadowState } =
        await import("@/lib/model-routing/snap-decision");
      snapPilotState = makeShadowState({
        prompt: params.latestPromptText ?? "",
        balanceCents: startingBalanceCents,
        windows: autoDecisionWindows,
      });
    } catch {
      // Shadow classification never changes admission.
    }
  }
  return withoutUndefined({
    ...(snapPilotState ? { snapPilotState } : {}),
    ...(autoDecisionObservation ? { autoDecisionObservation } : {}),
    selectedModelId: selectedModelId ?? mainModelSelection.id,
    modelId: mainModelSelection.id,
    agentOptions: {
      model: mainModelSelection,
      ...(subagentModelSelection
        ? { subagentModel: subagentModelSelection }
        : {}),
      ...(resolvedTeamRoleModels
        ? { teamRoleModels: resolvedTeamRoleModels }
        : {}),
      customInstructions: assistantFileLinkPrompt,
      permissionMode,
    },
    autoCommitEnabled,
    autoCreatePrEnabled,
    startingBalanceCents,
    windowBudgetCents,
    enforceCreditBlock: !isAdminUser,
    modelCreditTariff,
    workflowRunLimits: (
      await import("@/lib/billing/sandbox-limits")
    ).getWorkflowRunPlanLimits(
      isAdminUser ? "scale_monthly" : resolvedPlanId,
      isAdminUser,
    ),
    guidedFrontendWorkflowEnabled:
      preferences?.guidedFrontendWorkflowEnabled ?? false,
  });
}

async function runSnapRuntimeShadowStep(
  turn: import("@/lib/model-routing/snap-runtime-store").SnapPilotTurn,
  state: import("@/lib/model-routing/snap-decision").ShadowState,
): Promise<void> {
  "use step";
  try {
    const { runSnapRuntimeShadow } =
      await import("@/lib/model-routing/snap-runtime-service");
    await runSnapRuntimeShadow(turn, state);
  } catch {
    // Optional, sponsored observation cannot fail or re-route the admitted turn.
    console.warn("[snap-shadow] Observation unavailable");
  }
}
async function recordAutoDecisionObservationStep(
  input: Parameters<
    typeof import("@/lib/model-routing/auto-observation-store").recordAutoDecisionObservation
  >[0],
): Promise<void> {
  "use step";
  try {
    const { recordAutoDecisionObservation } =
      await import("@/lib/model-routing/auto-observation-store");
    await recordAutoDecisionObservation(input);
  } catch {
    // Observation does not alter or block the admitted route.
    console.warn("[auto-observation] Unable to persist admitted decision");
  }
}

async function persistInputMessages(
  chatId: string,
  messages: WebAgentUIMessage[],
): Promise<void> {
  const latestMessage = messages[messages.length - 1];
  if (!latestMessage) {
    return;
  }

  await Promise.all([
    persistUserMessage(chatId, latestMessage),
    persistAssistantMessageWithToolResults(chatId, latestMessage),
  ]);
}

function buildStepTiming(
  stepNumber: number,
  startedAt: Date,
  finishedAt: Date,
  finishReason?: string,
  rawFinishReason?: string,
): WorkflowRunStepTiming {
  return {
    stepNumber,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    finishReason,
    rawFinishReason,
  };
}

function withModelMetadata(
  metadata: WebAgentMessageMetadata | undefined,
  selectedModelId: string | undefined,
  modelId: string | undefined,
): WebAgentMessageMetadata {
  return {
    ...metadata,
    ...(selectedModelId ? { selectedModelId } : {}),
    ...(modelId ? { modelId } : {}),
  };
}

/**
 * Known upstream provider "we're out of capacity" messages that come back
 * as ordinary 200 response content instead of an HTTP error (e.g. a 429 or
 * 402). We saw this in production with DeepSeek-V4-Flash via the Opencode
 * Zen gateway: the provider's own monthly token allotment ran out and it
 * replied with a short Chinese string, which finished with the
 * non-standard `finishReason: "other"` yet otherwise looked like a normal
 * successful answer -- so it was rendered verbatim to the user as if it
 * were a real reply.
 *
 * This only rewrites what gets persisted/returned from this step; it does
 * not retroactively un-stream tokens that were already flushed live to the
 * client before the step finished (streaming is token-by-token, so we only
 * know the full text and finishReason after it's done). It does prevent
 * this message from ever being saved to chat history and re-rendered as a
 * real answer on reload, and flags the message so the frontend can show a
 * "try a different model" affordance instead.
 */
const PROVIDER_QUOTA_EXHAUSTED_PATTERNS = [
  /每月token额度已不足/, // DeepSeek-V4-Flash / Opencode Zen: "monthly token quota insufficient"
  /monthly (?:token )?(?:usage |quota )?limit (?:has been |is )?reached/i,
  /insufficient_quota/i,
  /you exceeded your current quota/i,
];

function detectProviderQuotaExhaustion(
  finishReason: string | undefined,
  responseText: string,
): boolean {
  if (finishReason !== "other") return false;
  const trimmed = responseText.trim();
  if (!trimmed) return false;
  return PROVIDER_QUOTA_EXHAUSTED_PATTERNS.some((pattern) =>
    pattern.test(trimmed),
  );
}

function extractPlainText(parts: WebAgentUIMessage["parts"]): string {
  return parts
    .filter((part) => part.type === "text")
    .map((part) => ("text" in part ? part.text : ""))
    .join("");
}

// Lets a user opt into the guided frontend workflow (see
// packages/agent/system-prompt.ts's GUIDED_FRONTEND_WORKFLOW_PROMPT) for
// a single turn even when their preferences.guidedFrontendWorkflowEnabled
// is off -- e.g. "use the guided frontend workflow to build a pricing
// page". Deliberately just a plain substring check (case-insensitive),
// same spirit as the existing "/<skill-name>" slash-command detection in
// packages/agent/system-prompt.ts -- no NLU, no session-level state.
const GUIDED_FRONTEND_WORKFLOW_TRIGGER_PHRASE = "guided frontend workflow";

function hasGuidedFrontendWorkflowTrigger(
  message: WebAgentUIMessage | undefined,
): boolean {
  if (!message || message.role !== "user") return false;
  return extractPlainText(message.parts)
    .toLowerCase()
    .includes(GUIDED_FRONTEND_WORKFLOW_TRIGGER_PHRASE);
}

function classifyContinuationOriginPolicy(
  user: WebAgentUIMessage,
  guidedMessage: WebAgentUIMessage | undefined = user,
): ContinuationOriginPolicy {
  const text =
    user.parts
      ?.filter(
        (p): p is { type: "text"; text: string } =>
          p.type === "text" && typeof p.text === "string",
      )
      .map((p) => p.text)
      .join("\n") ?? "";
  return {
    version: 1,
    planMode: /^\/plan(?:-mode)?(?:\s|$)/i.test(text.trimStart()),
    guidedTrigger: hasGuidedFrontendWorkflowTrigger(guidedMessage),
  };
}

function getSetupErrorMessage(error: unknown, isRepeatFailure = false): string {
  if (error instanceof Error) {
    if (error.message.includes("Connect GitHub")) {
      return "Connect GitHub to access this repository, then try again.";
    }

    if (error.message === "Session is archived") {
      return "This session is archived. Unarchive it to continue.";
    }
  }

  // Anything else (gateway/provider failures, transport errors, unexpected
  // exceptions) goes through the same sanitizer used for in-stream errors
  // -- never surface the raw error text here either.
  return toFriendlyChatErrorText(error, isRepeatFailure);
}

/**
 * Checks whether this chat has recently failed with the same error
 * category before -- feeds isRepeatFailure into getSetupErrorMessage /
 * toFriendlyChatErrorText so a deterministic, repeating failure reads
 * differently to the user than a one-off transient blip. Never throws;
 * a lookup failure just means we fall back to the generic message.
 */
async function checkIsRepeatFailureStep(
  chatId: string,
  errorCategory: ChatErrorCategory,
  excludeRunId: string,
  modelId: string | null,
): Promise<boolean> {
  "use step";

  // Dynamic import (not a static top-of-file import) is required here:
  // countRecentFailuresWithCategory transitively touches the drizzle db
  // client ("postgres", a Node built-in) via lib/db/client.ts, and the
  // Workflow SDK's bundler pulls in a statically-imported function's
  // *entire* module graph into the restricted "use workflow" bundle even
  // from within this "use step" function -- same reasoning as
  // resolveChatModelRuntime/checkVercelConnectedStep/etc. above.
  const { countRecentFailuresWithCategory } =
    await import("@/lib/db/workflow-runs");

  try {
    const priorFailureCount =
      errorCategory === "provider_unavailable"
        ? modelId?.trim()
          ? await countRecentFailuresWithCategory(
              chatId,
              errorCategory,
              excludeRunId,
              undefined,
              modelId,
            )
          : 0
        : await countRecentFailuresWithCategory(
            chatId,
            errorCategory,
            excludeRunId,
          );
    return priorFailureCount > 0;
  } catch (lookupError) {
    console.error(
      "[workflow] Failed to check for repeat failure:",
      lookupError,
    );
    return false;
  }
}

function isStepTimingError(
  error: unknown,
): error is Error & { stepTiming: WorkflowRunStepTiming } {
  return (
    error instanceof Error &&
    "stepTiming" in error &&
    typeof error.stepTiming === "object" &&
    error.stepTiming !== null
  );
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildGitHubCommitUrl(
  repoOwner: string,
  repoName: string,
  commitSha: string,
): string {
  return `https://github.com/${encodeURIComponent(repoOwner)}/${encodeURIComponent(repoName)}/commit/${encodeURIComponent(commitSha)}`;
}

function buildCommitData(
  result: Awaited<ReturnType<typeof runAutoCommitStep>>,
  repoOwner: string,
  repoName: string,
): WebAgentCommitData {
  if (result.error) {
    return {
      status: "error",
      committed: result.committed,
      pushed: result.pushed,
      commitMessage: result.commitMessage,
      commitSha: result.commitSha,
      url:
        result.pushed && result.commitSha
          ? buildGitHubCommitUrl(repoOwner, repoName, result.commitSha)
          : undefined,
      error: result.error,
    };
  }

  if (result.committed) {
    return {
      status: "success",
      committed: result.committed,
      pushed: result.pushed,
      commitMessage: result.commitMessage,
      commitSha: result.commitSha,
      url:
        result.pushed && result.commitSha
          ? buildGitHubCommitUrl(repoOwner, repoName, result.commitSha)
          : undefined,
    };
  }

  return {
    status: "skipped",
    committed: false,
    pushed: false,
  };
}

function buildPrData(
  result: Awaited<ReturnType<typeof runAutoCreatePrStep>>,
): WebAgentPrData {
  if (result.error) {
    return {
      status: "error",
      created: result.created,
      syncedExisting: result.syncedExisting,
      prNumber: result.prNumber,
      url: result.prUrl,
      error: result.error,
    };
  }

  if (result.skipped) {
    return {
      status: "skipped",
      created: result.created,
      syncedExisting: result.syncedExisting,
      prNumber: result.prNumber,
      url: result.prUrl,
      skipReason: result.skipReason,
    };
  }

  return withoutUndefined({
    status: "success",
    created: result.created,
    syncedExisting: result.syncedExisting,
    prNumber: result.prNumber,
    url: result.prUrl,
  });
}

function upsertAssistantDataPart(
  message: WebAgentUIMessage,
  part: WebAgentCommitDataPart | WebAgentPrDataPart,
): WebAgentUIMessage {
  const nextParts = [...message.parts];
  const existingIndex = nextParts.findIndex(
    (messagePart) =>
      messagePart.type === part.type && messagePart.id === part.id,
  );

  if (existingIndex >= 0) {
    nextParts[existingIndex] = part;
  } else {
    nextParts.push(part);
  }

  return {
    ...message,
    parts: nextParts,
  };
}

async function sendDataPart(
  writable: Writable,
  part: WebAgentCommitDataPart | WebAgentPrDataPart,
): Promise<boolean> {
  "use step";
  // This is a live-view receipt, not authority for an already executed
  // Git mutation. A failed/ambiguous sink write must not fail the model
  // turn, replay the step, or erase the structured DB result.
  let writer: WritableStreamDefaultWriter<UIMessageChunk> | undefined;
  try {
    const activeWriter = writable.getWriter();
    writer = activeWriter;
    return (
      (await waitWithinDeadline(async () => {
        await activeWriter.write(part);
        return true;
      }, 5_000)) === true
    );
  } catch {
    return false;
  } finally {
    try {
      writer?.releaseLock();
    } catch {
      // Lock release cannot establish that the marker was delivered.
    }
  }
}

/**
 * Writes the user's own message into the run stream.
 *
 * Stream writes must happen in a step ("Streams Cannot Be Used Directly
 * in Workflow Context"), which is why this is not inlined in
 * runAgentWorkflow.
 *
 * The run stream carries assistant output only, so replaying it cannot
 * reconstruct turn order on its own -- the SDK docs are explicit: "user
 * messages are not persisted to the stream by default, and need to be
 * explicitly persisted separately" (@workflow/ai docs/ai/chat-session-
 * modeling.mdx:146). Emitting a marker in the workflow's first statements
 * means a reconnecting viewer can rebuild the turn from the stream alone
 * even when its SSR transcript is stale, instead of depending on a merge
 * that only the client can perform.
 */
async function sendSegmentHandoffMarker(writable: Writable, nextRunId: string) {
  "use step";
  const writer = writable.getWriter();
  try {
    await writer.write({
      type: "data-segment-handoff",
      data: { nextRunId },
    } as UIMessageChunk);
  } finally {
    writer.releaseLock();
  }
}

/**
 * Runs the actual GitHub commit/push work for the agent's
 * `github_commit_and_push` tool as a step, NOT inline in the workflow
 * function. `performAutoCommit` (and everything it touches -- the
 * sandbox client, git helpers, the GitHub App/Octokit client) pulls in
 * Node.js built-ins (`path`, and `nanoid` transitively) that the
 * Workflow SDK's bundler refuses to include in the restricted
 * "use workflow" environment, even behind a dynamic `import()`. Steps
 * run in a normal Node.js function environment with no such
 * restriction, so this needs to be its own step, called from the
 * workflow's `github.commitAndPush` closure below rather than inlined
 * there. Takes/returns only plain, serializable data (sandbox *state*,
 * not the connected client) since step boundaries are checkpointed.
 */
async function performAgentCommitAndPush(params: {
  sandboxState: NonNullable<OpenAgentCallOptions["sandbox"]>["state"];
  userId: string;
  sessionId: string;
  sessionTitle: string;
  repoOwner: string;
  repoName: string;
  commitMessage?: string;
}): Promise<{
  committed: boolean;
  pushed: boolean;
  commitSha?: string;
  commitUrl?: string;
  error?: string;
}> {
  "use step";

  const { connectSandbox } = await import("@entry-agents/sandbox");
  const { performAutoCommit } = await import("@/lib/chat/auto-commit-direct");

  const sandbox = await connectSandbox(params.sandboxState, {
    createIfMissing: false,
    resume: false,
  });
  const result = await performAutoCommit({
    sandbox,
    userId: params.userId,
    sessionId: params.sessionId,
    sessionTitle: params.sessionTitle,
    repoOwner: params.repoOwner,
    repoName: params.repoName,
    ...(params.commitMessage ? { commitMessage: params.commitMessage } : {}),
  });
  return withoutUndefined({
    committed: result.committed,
    pushed: result.pushed,
    commitSha: result.commitSha,
    commitUrl: result.commitUrl,
    error: result.error,
  });
}

async function performAgentCreatePullRequest(params: {
  sandboxState: NonNullable<OpenAgentCallOptions["sandbox"]>["state"];
  userId: string;
  sessionId: string;
  sessionTitle: string;
  repoOwner: string;
  repoName: string;
  title?: string;
  body?: string;
  baseBranch?: string;
  draft?: boolean;
  autoSummarize?: boolean;
}): Promise<{
  success: boolean;
  prNumber?: number;
  prUrl?: string;
  title?: string;
  body?: string;
  baseBranch?: string;
  headBranch?: string;
  draft?: boolean;
  autoSummarized?: boolean;
  error?: string;
}> {
  "use step";

  const [
    { connectSandbox },
    { performAutoCommit },
    {
      ENTRY_AGENTS_PR_FOOTER,
      appendPullRequestContextSection,
      generatePullRequestContentFromSandbox,
    },
    { withScopedInstallationOctokit },
    { verifyRepoAccess },
    { getUserGitHubToken },
    { getOctokit },
    { openPullRequest },
    { updateSession },
  ] = await Promise.all([
    import("@entry-agents/sandbox"),
    import("@/lib/chat/auto-commit-direct"),
    import("@/lib/github/pr-content"),
    import("@/lib/github/app"),
    import("@/lib/github/access"),
    import("@/lib/github/token"),
    import("@/lib/github/client"),
    import("@/lib/github/pulls"),
    import("@/lib/db/sessions"),
  ]);

  const sandbox = await connectSandbox(params.sandboxState, {
    createIfMissing: false,
    resume: false,
  });
  const cwd = sandbox.workingDirectory;

  // Commit & push any pending uncommitted changes first so the remote branch
  // always matches the working tree before generating the PR summary.
  const statusCheck = await sandbox.exec("git status --porcelain", cwd, 10_000);
  if (statusCheck.stdout.trim()) {
    const commitRes = await performAutoCommit({
      sandbox,
      userId: params.userId,
      sessionId: params.sessionId,
      sessionTitle: params.sessionTitle,
      repoOwner: params.repoOwner,
      repoName: params.repoName,
    });
    if (!commitRes.pushed && commitRes.error) {
      return withoutUndefined({
        success: false,
        error: `Failed to push uncommitted changes before opening PR: ${commitRes.error}`,
      });
    }
  }

  const branchRes = await sandbox.exec(
    "git rev-parse --abbrev-ref HEAD",
    cwd,
    5_000,
  );
  const headBranch = branchRes.stdout.trim();
  if (!headBranch || headBranch === "HEAD") {
    return withoutUndefined({
      success: false,
      error:
        "Cannot create a pull request from detached HEAD. Checkout a feature branch first.",
    });
  }

  // Resolve default base branch from GitHub if not explicitly specified.
  let baseBranch = params.baseBranch?.trim() || "";
  const userToken = await getUserGitHubToken(params.userId).catch(() => null);
  const access = await verifyRepoAccess({
    userId: params.userId,
    owner: params.repoOwner,
    repo: params.repoName,
    requiredUserPermission: "write",
  }).catch(() => null);

  if (!baseBranch && access?.ok && access.defaultBranch) {
    baseBranch = access.defaultBranch;
  }

  const runWithOctokit = async <T>(
    fn: (
      octokit: NonNullable<Awaited<ReturnType<typeof getOctokit>>["octokit"]>,
    ) => Promise<T>,
  ): Promise<T> => {
    if (access?.ok) {
      return await withScopedInstallationOctokit({
        installationId: access.installationId,
        repositoryId: access.repositoryId,
        permissions: {
          contents: "read",
          pull_requests: "write",
          metadata: "read",
        },
        operation: fn,
      });
    }
    if (!userToken) {
      throw new Error(
        "GitHub authentication unavailable. Connect GitHub in Settings.",
      );
    }
    const resolved = await getOctokit(userToken);
    if (!resolved.octokit) {
      throw new Error("GitHub client could not be initialized.");
    }
    return fn(resolved.octokit);
  };

  if (!baseBranch) {
    baseBranch = await runWithOctokit(async (octokit) => {
      const { data } = await octokit.rest.repos.get({
        owner: params.repoOwner,
        repo: params.repoName,
      });
      return data.default_branch || "main";
    }).catch(() => "main");
  }

  if (headBranch === baseBranch) {
    return withoutUndefined({
      success: false,
      error: `Current branch '${headBranch}' is the same as base branch '${baseBranch}'. Create a feature branch before opening a PR.`,
    });
  }

  let title = params.title?.trim() ?? "";
  let body = params.body?.trim() ?? "";
  let autoSummarized = false;
  const shouldAutoSummarize = params.autoSummarize === true || !title || !body;

  if (shouldAutoSummarize) {
    const generated = await generatePullRequestContentFromSandbox({
      sandbox,
      sessionId: params.sessionId,
      sessionTitle: params.sessionTitle,
      baseBranch,
      branchName: headBranch,
    });
    if (generated.success) {
      if (!title || params.autoSummarize === true) {
        title = generated.title;
      }
      if (!body || params.autoSummarize === true) {
        body = generated.body;
      }
      autoSummarized = true;
    } else if (!title) {
      title = params.sessionTitle || `Changes from ${headBranch}`;
    }
  }

  body = appendPullRequestContextSection(body, ENTRY_AGENTS_PR_FOOTER);

  try {
    const opened = await runWithOctokit((octokit) =>
      openPullRequest({
        octokit,
        repoUrl: `https://github.com/${params.repoOwner}/${params.repoName}`,
        branchName: headBranch,
        title,
        body,
        baseBranch,
        isDraft: Boolean(params.draft),
      }),
    );

    if (!opened.success || !opened.prNumber || !opened.prUrl) {
      return withoutUndefined({
        success: false,
        error: opened.error ?? "Failed to open pull request on GitHub.",
      });
    }

    await updateSession(params.sessionId, {
      prNumber: opened.prNumber,
      prStatus: "open",
      branch: headBranch,
    }).catch(() => undefined);

    return withoutUndefined({
      success: true,
      prNumber: opened.prNumber,
      prUrl: opened.prUrl,
      title,
      body,
      baseBranch,
      headBranch,
      draft: Boolean(params.draft),
      autoSummarized,
    });
  } catch (error) {
    return withoutUndefined({
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Failed to create pull request",
    });
  }
}

/**
 * Cheap Vercel-account-linked check for the agent's `vercel_cli` tool,
 * run as its own step -- same reasoning as performAgentCommitAndPush
 * above: hasVercelAccountLinked's module touches the drizzle db client
 * ("postgres") and, transitively via lib/auth/config, "nanoid", both
 * Node built-ins the Workflow SDK's bundler refuses to include in the
 * restricted "use workflow" environment even behind a dynamic import()
 * -- the target function itself has to carry the "use step" directive
 * for the bundler to extract it instead of inlining it. Kept separate
 * from performAgentVercelCli (which needs the *real* token, fetched
 * fresh right before actually running a CLI command -- better-auth
 * refreshes it purely from the stored (providerId, userId) refresh
 * token, no request-scoped headers involved, same as the GitHub token
 * fetch in lib/github/token.ts) since this only needs a cheap
 * existence check to decide whether to surface the tool at all.
 */
/**
 * Fetches the live model/pricing catalog for the per-turn cost pill, as
 * its own step -- same reasoning as checkVercelConnectedStep just below:
 * lib/models-with-context.ts's catalog functions can touch the drizzle
 * db client ("postgres", a Node built-in) through
 * lib/db/model-overrides.ts, a Node module the Workflow SDK's bundler
 * refuses to include in the restricted "use workflow" environment when
 * reached via a static top-of-file import -- even though the actual
 * live-pricing HTTP call itself (fetchGatewayModels, via the
 * workflow-safe hoisted `fetch`) is fine on its own. Loaded via dynamic
 * import() inside this "use step" function instead, same fix as every
 * other DB/Node-module touchpoint in this file.
 *
 * PERF + PRICING FIX 2026-09-15: this step used to call
 * fetchAvailableLanguageModels(), which (a) ran the admin kill-switch DB
 * query (filterDisabledModels -> model-overrides) on EVERY turn's
 * critical path just to price usage, and (b) per the 2026-08-17 pricing
 * lesson, using the filtered catalog for cost lookup is wrong anyway --
 * an admin disabling a model mid-conversation would silently stop its
 * usage from being priced/debited. Switched to fetchModelCostCatalog()
 * (pricing-only, unfiltered, kill-switch-free), which is both cheaper
 * per turn and correct.
 */
// Model cost catalog loading is now consolidated inside prepareTurnBootstrapStep.

/** Build the CLI context only from a freshly gated workspace, never the
 * turn's old sandbox snapshot. */
async function resolveCurrentSandboxContext(
  agentOptions: WorkflowAgentOptions,
  beforeCommand: () => Promise<{ sandboxState: SandboxState }>,
): Promise<NonNullable<WorkflowAgentOptions["sandbox"]>> {
  const { sandboxState } = await beforeCommand();
  const localRootDir =
    sandboxState.type === "local" &&
    "rootDir" in sandboxState &&
    typeof sandboxState.rootDir === "string"
      ? sandboxState.rootDir
      : null;
  const rawWorkingDir =
    agentOptions.sandbox?.workingDirectory ??
    localRootDir ??
    "/home/boxd/workspace";
  const workingDirectory =
    sandboxState.type === "boxd" &&
    (rawWorkingDir === "/workspace" ||
      rawWorkingDir === "/var/tmp/entry/workspace")
      ? "/home/boxd/workspace"
      : rawWorkingDir;
  return { ...agentOptions.sandbox, state: sandboxState, workingDirectory };
}

/**
 * Workspace lifecycle control for the agent's `sandbox` tool.
 *
 * Each action maps 1:1 onto the server-side implementation the UI and the
 * scheduled sandboxLifecycleWorkflow already use -- there is deliberately no
 * second code path here, so an agent-driven provision/migrate/delete behaves
 * exactly like the button press or the cron tick the user already trusts.
 * Every step is a separate "use step" for the usual reason: these modules
 * pull in the drizzle client ("postgres") and the Vercel Sandbox SDK, which
 * the Workflow SDK's restricted "use workflow" bundle refuses to include.
 */
async function getSandboxStatusStep(
  sessionId: string,
): Promise<Record<string, unknown>> {
  "use step";

  const { getSessionById } = await import("@/lib/db/sessions");
  const { hasResumableSandboxState, canOperateOnSandbox } =
    await import("@/lib/sandbox/utils");
  const { getSandboxCapabilities } =
    await import("@entry-agents/sandbox/registry.js");

  const session = await getSessionById(sessionId);
  if (!session) {
    throw new Error("Session not found");
  }

  const state = session.sandboxState;
  const capabilities = state ? getSandboxCapabilities(state.type) : undefined;
  return withoutUndefined({
    status: !state
      ? "missing"
      : canOperateOnSandbox(state)
        ? state.type === "boxd"
          ? "unverified"
          : "running"
        : hasResumableSandboxState(state)
          ? "paused"
          : "missing",
    lifecycleState: session.lifecycleState,
    // MUST be a string, not a Date. This object is a tool RESULT, so it is
    // replayed through convertToModelMessages on the next step -- and the
    // ModelMessage schema accepts only string/number/boolean/null/record/
    // array there, rejecting a Date with AI_InvalidPromptError ("messages
    // do not match the ModelMessage[] schema") that killed the turn and
    // surfaced as a generic failure. ISO-8601 is what the UI already
    // expects (see session-chat-context's sandboxExpiresAt handling).
    sandboxExpiresAt: session.sandboxExpiresAt?.toISOString() ?? null,
    hasRepo: Boolean(session.repoOwner && session.repoName),
    isArchived: session.status === "archived",
    ...(capabilities ? { capabilities } : {}),
  });
}

async function provisionSandboxStep(
  sessionId: string,
): Promise<Record<string, unknown>> {
  "use step";

  const { kickSandboxProvisioningWorkflow } =
    await import("@/lib/sandbox/provisioning-kick");

  // Reuses the session's own provisioning claim-lock, so a concurrent UI
  // click or lifecycle run can't double-provision.
  const kick = await kickSandboxProvisioningWorkflow(sessionId);
  return withoutUndefined({
    kickStatus: kick.status,
    started: Boolean(kick.runId),
  });
}

async function reconnectSandboxStep(
  sessionId: string,
): Promise<Record<string, unknown>> {
  "use step";

  const { getSessionById } = await import("@/lib/db/sessions");
  const { hasResumableSandboxState, hasRuntimeSandboxState } =
    await import("@/lib/sandbox/utils");

  const session = await getSessionById(sessionId);
  if (!session) {
    throw new Error("Session not found");
  }
  if (session.status === "archived") {
    throw new Error("Session is archived");
  }

  // Nothing to resume from -- say so rather than silently provisioning a
  // brand-new workspace (reconnect and provision are different intents).
  if (
    !hasRuntimeSandboxState(session.sandboxState) &&
    !hasResumableSandboxState(session.sandboxState)
  ) {
    return {
      reconnected: false,
      reason: "no-resumable-workspace",
      hint: "No paused or running workspace to reconnect to. Reconnect cannot create a workspace. A normal workspace command can request initial setup; do not repeatedly reconnect.",
    };
  }

  // Reuses the session's own provisioning/resume path, so a reconnect behaves
  // exactly like the UI's reconnect button.
  const { kickSandboxProvisioningWorkflow } =
    await import("@/lib/sandbox/provisioning-kick");
  const kick = await kickSandboxProvisioningWorkflow(sessionId);
  const reason = "reason" in kick ? kick.reason : undefined;
  const {
    PROVISIONING_STATE_UNKNOWN_NOTICE,
    PROVISIONING_RECOVERY_REQUIRED_NOTICE,
  } = await import("@/lib/sandbox/provisioning-blockers");
  return withoutUndefined({
    kickStatus: kick.status,
    reconnected: kick.status === "active",
    started: Boolean(kick.runId),
    reason,
    ...(reason === "provisioning-status-unknown"
      ? { hint: PROVISIONING_STATE_UNKNOWN_NOTICE }
      : reason === "provisioning-recovery-required"
        ? { hint: PROVISIONING_RECOVERY_REQUIRED_NOTICE }
        : {}),
  });
}

async function snapshotSandboxStep(
  sessionId: string,
): Promise<Record<string, unknown>> {
  "use step";

  const { getSessionById, updateSession } = await import("@/lib/db/sessions");
  const { connectSandbox } = await import("@entry-agents/sandbox");
  const { canOperateOnSandbox, hasResumableSandboxState } =
    await import("@/lib/sandbox/utils");

  const session = await getSessionById(sessionId);
  if (!session) {
    throw new Error("Session not found");
  }
  if (!canOperateOnSandbox(session.sandboxState)) {
    throw new Error(
      "There is no running workspace to snapshot. Start one with the provision action first.",
    );
  }

  const sandbox = await connectSandbox(session.sandboxState, {
    createIfMissing: false,
    resume: false,
  });
  if (!sandbox.snapshot) {
    return {
      snapshotted: false,
      reason: "unsupported",
      hint: "This sandbox does not support snapshots.",
    };
  }

  const result = await sandbox.snapshot();
  // Persist the snapshot id so a later reconnect can restore it, and move the
  // lifecycle into the same hibernated state the status route uses.
  const currentState = session.sandboxState;
  await updateSession(sessionId, {
    snapshotUrl: result.snapshotId,
    snapshotCreatedAt: new Date(),
    lifecycleState: hasResumableSandboxState(currentState)
      ? "hibernated"
      : "provisioning",
  });

  return withoutUndefined({ snapshotted: true, snapshotId: result.snapshotId });
}

async function deleteSandboxStep(
  sessionId: string,
): Promise<Record<string, unknown>> {
  "use step";

  const { getSessionById, updateSession } = await import("@/lib/db/sessions");
  const { connectSandbox } = await import("@entry-agents/sandbox");
  const { canOperateOnSandbox, clearSandboxState, hasResumableSandboxState } =
    await import("@/lib/sandbox/utils");

  const session = await getSessionById(sessionId);
  if (!session) {
    throw new Error("Session not found");
  }
  if (!canOperateOnSandbox(session.sandboxState)) {
    // Idempotent, matching DELETE /api/sandbox.
    return { deleted: true, alreadyStopped: true };
  }

  const sandbox = await connectSandbox(session.sandboxState, {
    createIfMissing: false,
    resume: false,
  });
  await sandbox.stop();

  const clearedState = clearSandboxState(session.sandboxState);
  await updateSession(sessionId, {
    sandboxState: clearedState,
    snapshotUrl: null,
    snapshotCreatedAt: null,
    lifecycleState: hasResumableSandboxState(clearedState)
      ? "hibernated"
      : "provisioning",
    sandboxExpiresAt: null,
    hibernateAfter: null,
    lifecycleRunId: null,
    lifecycleError: null,
  });

  return {
    deleted: true,
    lifecycleState: hasResumableSandboxState(clearedState)
      ? "hibernated"
      : "provisioning",
  };
}

// GitHub & Vercel connectivity checks are now consolidated inside prepareTurnBootstrapStep.

/**
 * Runs one generic GitHub REST API call for the agent's `github_cli`
 * tool's 'api' action, as a step -- same reasoning as
 * performAgentCommitAndPush: the Octokit client pulls in Node built-ins
 * the Workflow SDK's restricted "use workflow" bundler won't include, so
 * this has to be its own step. Deliberately generic (method + path +
 * params, not a fixed set of endpoints) so the agent can do essentially
 * anything the GitHub API supports -- list/create/update/close/merge
 * PRs and issues, comments, reviews, labels, branches, releases -- not
 * just whatever handful of actions we thought to hardcode.
 */
async function findUserGithubSecretToken(
  userId: string,
): Promise<string | null> {
  const { getDecryptedUserSecretsForExecution } =
    await import("@/lib/db/secrets");
  const { secrets } = await getDecryptedUserSecretsForExecution(userId).catch(
    () => ({ secrets: [] }),
  );
  const ghSecret = secrets.find(
    (s) =>
      s.allowedHosts?.some((h) => /(?:^|\.)github\.com$/i.test(h.trim())) ||
      /^(?:GH_TOKEN|GITHUB_TOKEN|GITHUB_PAT)$/i.test(s.name),
  );
  return ghSecret?.value ?? null;
}

const INTEGRATION_SCOPE_ERROR_HINT =
  "Entry's GitHub App token only has write access to repositories where the Entry GitHub App is installed (your own repos and forks). GitHub blocks creating PRs or issues directly on external upstream repositories (`Resource not accessible by integration`). Open the PR via the GitHub compare URL on your pushed fork branch, or add a GitHub Personal Access Token (e.g. `GITHUB_PAT` locked to `api.github.com`) in Settings → Secrets.";

async function performAgentGithubApiRequest(params: {
  userId: string;
  // Optional since GitHub was decoupled from the session's repo: an
  // absolute API path ("/user", "/repos/{owner}/{repo}/...") needs
  // neither. Only repo-relative paths use them.
  repoOwner?: string;
  repoName?: string;
  method: string;
  path: string;
  // NOT optional: a step argument of `undefined` cannot be serialized by
  // the Workflow SDK, and failing to serialize is a non-retryable
  // USER_ERROR that kills the whole run. Callers pass `?? {}` so the
  // type system enforces it. (The tool-level `params` in
  // packages/agent/types.ts stays optional -- it is the *tool input*,
  // which legitimately omits it.)
  params: Record<string, unknown>;
}): Promise<GithubApiResult> {
  "use step";

  const { getOctokit, getUserOctokit } = await import("@/lib/github/client");

  let octokit = await getUserOctokit(params.userId);
  let usedSecretFallback = false;
  if (!octokit) {
    const secretToken = await findUserGithubSecretToken(params.userId);
    if (secretToken) {
      const res = await getOctokit(secretToken);
      octokit = res.octokit;
      usedSecretFallback = true;
    }
  }
  if (!octokit) {
    return {
      success: false,
      error:
        "No GitHub token available. Connect GitHub in Settings or add a GitHub API key locked to api.github.com.",
    };
  }

  const rawPath = params.path.trim();
  // Absolute paths pass through untouched (account-level API calls with no
  // connected repository); repo-relative ones expand against the session's
  // repo, which the caller has already verified is present.
  const fullPath = rawPath.startsWith("/")
    ? rawPath
    : `/repos/${params.repoOwner ?? ""}/${params.repoName ?? ""}/${rawPath.replace(/^\/+/, "")}`;

  const runRequest = async (client: NonNullable<typeof octokit>) => {
    const response = await client.request(
      `${params.method} ${fullPath}`,
      params.params ?? {},
    );
    return withoutUndefined({
      success: true,
      status: response.status,
      ...(response.data !== undefined ? { data: response.data } : {}),
    });
  };

  try {
    return await runRequest(octokit);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "GitHub API request failed";
    const status =
      typeof error === "object" && error !== null && "status" in error
        ? (error as { status?: number }).status
        : undefined;

    if (
      !usedSecretFallback &&
      status === 403 &&
      /resource not accessible by integration/i.test(message)
    ) {
      const secretToken = await findUserGithubSecretToken(params.userId);
      if (secretToken) {
        try {
          const { octokit: patOctokit } = await getOctokit(secretToken);
          if (patOctokit) {
            return await runRequest(patOctokit);
          }
        } catch (retryErr) {
          const retryMsg =
            retryErr instanceof Error ? retryErr.message : message;
          const retryStatus =
            typeof retryErr === "object" &&
            retryErr !== null &&
            "status" in retryErr
              ? (retryErr as { status?: number }).status
              : status;
          return withoutUndefined({
            success: false,
            ...(retryStatus !== undefined ? { status: retryStatus } : {}),
            error: retryMsg,
          });
        }
      }
      return withoutUndefined({
        success: false,
        status: 403,
        error: `${message}. ${INTEGRATION_SCOPE_ERROR_HINT}`,
      });
    }

    return withoutUndefined({
      success: false,
      // Omit (never assign) an undefined status: the Workflow SDK cannot
      // serialise `undefined`, so an explicit `status: undefined` is a
      // non-retryable USER_ERROR that kills the whole run -- the
      // "context step value / problematicValue undefined" failure.
      ...(status !== undefined ? { status } : {}),
      error: message,
    });
  }
}

function shellEscapeForVercelEnv(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

// Deliberately not the real token -- just enough for the Vercel CLI's own
// local "am I logged in" check to pass so it doesn't drop into an
// interactive browser-login flow instead of running the command. The
// actual Authorization header sent to api.vercel.com is overwritten with
// the real token by the sandbox's network-egress credential broker (see
// setVercelAuthToken), so this placeholder value is never actually
// presented to Vercel and is harmless even if it leaked.
//
// FIXED 2026-09-12: this used to be "sandboxed-cli-do-not-use", which
// contains hyphens. The real `vercel` CLI validates --token/VERCEL_TOKEN
// client-side with `token.match(/(\W)/g)` -- ANY non-word character
// (hyphens included) fails with "Invalid token... Must not contain:
// '-'" before the process ever makes a network call, so the
// network-egress broker never got a chance to swap in the real token.
// Confirmed via a live session: every vercel_cli call was silently
// dead on arrival despite the broker mechanism being correctly wired.
// Word-only placeholder (letters/digits/underscore) passes that regex
// and lets the real request reach the broker.
const VERCEL_CLI_PLACEHOLDER_TOKEN = "sandboxed_cli_do_not_use";

/**
 * Runs an arbitrary Vercel CLI command for the agent's `vercel_cli` tool
 * within runAgentStep; the credential stays inside that existing durable
 * step and never crosses a separate step argument/result. Fetches a fresh
 * per-user Vercel OAuth token (better-auth auto-refreshes it) plus the
 * Vercel project already linked to this repo, then brokers the real
 * token at the sandbox's network-egress layer for api.vercel.com only
 * (see setVercelAuthToken / buildCredentialBrokeringPolicy in
 * packages/sandbox/vercel/sandbox.ts -- the same zero-exposure mechanism
 * already used for GitHub) instead of setting it as an env var on the
 * exec'd process. The sandbox -- where the agent's own bash tool has
 * full shell access -- never has the real token in its process
 * environment, filesystem, or command history; only a harmless
 * placeholder value is ever visible there. The network policy is always
 * cleared in a `finally` immediately after the command completes, even
 * on error/timeout.
 *
 * FIXED 2026-09-12: this used to assume the `vercel` binary was already
 * on PATH in the sandbox base image (an old comment near
 * ENSURE_GH_CLI_INSTALLED below claimed exactly that, contrasting it
 * with `gh`, which needed its own install guard). Confirmed wrong via a
 * live session: the sandbox base image only ships node/npm/pnpm/bun/jq,
 * nothing Vercel-specific, so every vercel_cli call failed with
 * "command not found" until the agent happened to fall back to
 * vercel_api instead. Added ENSURE_VERCEL_CLI_INSTALLED, same
 * lazy-install-once-per-session pattern as ENSURE_GH_CLI_INSTALLED, via
 * `npm install -g vercel` (npm is always present, so no release-binary
 * download dance like gh needed).
 */
// Lazy, one-time-per-sandbox install guard for the `vercel` CLI -- see
// the FIXED 2026-09-12 note on performAgentVercelCli's docstring above
// for why this exists (the base sandbox image does NOT ship it, despite
// an earlier comment near ENSURE_GH_CLI_INSTALLED claiming otherwise).
//
// FIXED 2026-11-10: this used to be a bare
//   `command -v vercel || npm install -g vercel`
// which silently no-oped whenever npm was absent -- and the boxd base
// image ships NEITHER node NOR npm (verified live: `command -v npm` is
// empty; only git/apt exist). The install then failed with its output
// discarded (`>/dev/null 2>&1`), so `vercel <args>` ran next and died
// with "vercel: command not found", exactly the failure the guard was
// added to prevent. Now the guard bootstraps node+npm via apt first when
// absent (the same root-first apt path the git guard in boxd/connect.ts
// proves works on this image), then installs the CLI globally.
const ENSURE_VERCEL_CLI_INSTALLED = [
  "command -v vercel >/dev/null 2>&1 || {",
  "  command -v npm >/dev/null 2>&1 || {",
  "    apt-get update -qq && apt-get install -y -qq nodejs npm;",
  "  };",
  "  npm install -g vercel >/dev/null 2>&1;",
  "}",
].join(" ");

async function performAgentVercelCli(params: {
  userId: string;
  resolveWorkspace: () => Promise<NonNullable<WorkflowAgentOptions["sandbox"]>>;
  repoOwner?: string;
  repoName?: string;
  args: string;
}): Promise<VercelCliToolResult> {
  // This is a normal helper invoked inside runAgentStep ("use step").
  // Do not make the token, closures, or workspace callback durable inputs.

  const { getUserVercelToken, refreshUserVercelToken, isVercelAuthFailure } =
    await import("@/lib/vercel/token");
  const { getVercelProjectLinkByRepo } =
    await import("@/lib/db/vercel-project-links");

  let token: string | null;
  try {
    token = await getUserVercelToken(params.userId);
  } catch {
    return { success: false, error: "Failed to read Vercel credentials." };
  }

  if (!token) {
    return {
      success: false,
      error:
        "No usable Vercel access token. Connect or reconnect Vercel in Settings → Accounts. Repeated retries will not repair credentials; continue the rest of the task without Vercel.",
    };
  }

  // The turn's advertised connection can go stale. Only after obtaining
  // an actual usable credential may this tool demand/provision a workspace.
  const workspace = await params.resolveWorkspace();
  const { connectSandbox, withTemporaryVercelAuth } =
    await import("@entry-agents/sandbox");
  const projectLink =
    params.repoOwner && params.repoName
      ? await getVercelProjectLinkByRepo(
          params.userId,
          params.repoOwner,
          params.repoName,
        )
      : null;

  const sandbox = await connectSandbox(workspace.state, {
    createIfMissing: false,
    resume: false,
  });

  if (!sandbox.setVercelAuthToken) {
    return {
      success: false,
      error:
        "This sandbox doesn't support secure Vercel CLI credential brokering.",
    };
  }

  const scopeFlag = projectLink?.teamSlug
    ? ` --scope=${shellEscapeForVercelEnv(projectLink.teamSlug)}`
    : "";
  // Brokered VERCEL_TOKEN is injected directly by withTemporaryVercelAuth into
  // the execution environment for this command only. We ALSO pass it
  // explicitly as `--token "$VERCEL_TOKEN"` (expanded by the sandbox shell,
  // so the literal token never appears in the command string / history):
  // without auth.json on disk, CLI subcommands that don't honour the env var
  // fall back to "No existing credentials found" / interactive login.
  const hasExplicitToken = /(?:^|\s)(?:--token|-t)(?:=|\s|$)/.test(params.args);
  const tokenFlag = hasExplicitToken ? "" : ' --token "$VERCEL_TOKEN"';
  const command = `${ENSURE_VERCEL_CLI_INSTALLED}; vercel ${params.args}${scopeFlag}${tokenFlag}`;

  const usedTokens: string[] = [token];
  const redact = (text: string) => {
    if (!text) return text;
    let out = text;
    for (const t of usedTokens) out = out.split(t).join("[REDACTED]");
    return out.split(VERCEL_CLI_PLACEHOLDER_TOKEN).join("[REDACTED]");
  };

  try {
    let result = await withTemporaryVercelAuth(sandbox, token, () =>
      sandbox.exec(command, workspace.workingDirectory, 120000),
    );

    // One-shot refresh + retry when Vercel rejected the credentials (expired
    // or revoked OAuth token) -- the agent should never have to see
    // "invalid token" for something we can fix transparently.
    if (
      !result.success &&
      isVercelAuthFailure({ text: `${result.stdout}\n${result.stderr}` })
    ) {
      const refreshed = await refreshUserVercelToken(params.userId);
      if (refreshed && refreshed !== token) {
        usedTokens.push(refreshed);
        result = await withTemporaryVercelAuth(sandbox, refreshed, () =>
          sandbox.exec(command, workspace.workingDirectory, 120000),
        );
      }
      if (
        !result.success &&
        isVercelAuthFailure({ text: `${result.stdout}\n${result.stderr}` })
      ) {
        return {
          success: false,
          error:
            "Vercel rejected the credentials after the bounded refresh attempt. Reconnect Vercel in Settings → Accounts before retrying.",
        };
      }
    }

    return withoutUndefined({
      success: result.success,
      exitCode: result.exitCode,
      stdout: redact(result.stdout),
      stderr: redact(result.stderr),
    });
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? redact(error.message)
          : "Vercel CLI command failed",
    };
  }
}

// Deliberately not the real token -- same reasoning as
// VERCEL_CLI_PLACEHOLDER_TOKEN above, just for `gh`'s own local
// "am I logged in" check. The real Authorization header sent to
// api.github.com/github.com/uploads.github.com/codeload.github.com is
// overwritten with the real scoped installation token by the sandbox's
// existing GitHub credential broker (withTemporaryGitHubAuth /
// setGitHubAuthToken -- the same mechanism auto-commit-direct.ts already
// uses for git push), so this placeholder is never actually presented to

// One-time-per-command install guard for `gh` -- the sandbox base image
// isn't guaranteed to ship the GitHub CLI (and, as of 2026-09-12, we
// know it doesn't ship the Vercel CLI either -- see
// ENSURE_VERCEL_CLI_INSTALLED / performAgentVercelCli's docstring above
// for that fix; this comment used to claim otherwise, which was wrong),
// so this downloads the static release binary straight from GitHub's
// own release assets (no apt/sudo dependency, works regardless of the
// base image's package manager) the first time it's missing, then
// reuses it for the rest of the session.
const ENSURE_GH_CLI_INSTALLED = [
  "command -v gh >/dev/null 2>&1 || {",
  "  GH_VER=$(curl -fsSL https://api.github.com/repos/cli/cli/releases/latest",
  '    | grep -m1 tag_name | grep -oE "[0-9]+\\.[0-9]+\\.[0-9]+");',
  '  mkdir -p "$HOME/.local/bin";',
  // literal bash syntax for the shell to expand ($GH_VER), not JS
  // oxlint-disable-next-line no-template-curly-in-string
  '  curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VER}/gh_${GH_VER}_linux_amd64.tar.gz" -o /tmp/gh-cli.tar.gz &&',
  "    tar -xzf /tmp/gh-cli.tar.gz -C /tmp &&",
  // literal bash syntax for the shell to expand ($GH_VER), not JS
  // oxlint-disable-next-line no-template-curly-in-string
  '    cp "/tmp/gh_${GH_VER}_linux_amd64/bin/gh" "$HOME/.local/bin/gh" &&',
  '    chmod +x "$HOME/.local/bin/gh";',
  "}",
].join(" ");

/**
 * Runs an arbitrary `gh <args>` command for the agent's `github_cli`
 * tool's 'cli' action, as a step -- same zero-token-exposure reasoning
 * as performAgentVercelCli below, reusing the exact broker mechanism
 * auto-commit-direct.ts already relies on for git push
 * (withTemporaryGitHubAuth / setGitHubAuthToken): a short-lived GitHub
 * App installation token, scoped to exactly this one repo, is injected
 * as an Authorization header at the sandbox's network-egress layer for
 * api.github.com/github.com/uploads.github.com/codeload.github.com
 * only -- the sandbox process (where the agent's own bash tool has full
 * shell access) never sees the real token, only the harmless
 * GITHUB_CLI_PLACEHOLDER_TOKEN needed for `gh`'s own local login check.
 * Minted with write access across the common gh-cli surface (contents,
 * issues, pull_requests, actions, checks, statuses, workflows) but
 * deliberately NOT 'administration' -- repo settings/deletion/transfer
 * stay out of scope for an agent-initiated CLI call. Always revoked in
 * a `finally`, even on error/timeout, same as auto-commit-direct.ts.
 */
async function performAgentGithubCli(params: {
  userId: string;
  sandboxState: NonNullable<OpenAgentCallOptions["sandbox"]>["state"];
  workingDirectory: string;
  repoOwner?: string;
  repoName?: string;
  args: string;
}): Promise<GithubRawCliResult> {
  "use step";

  const { connectSandbox, withTemporaryGitHubAuth } =
    await import("@entry-agents/sandbox");
  const { verifyRepoAccess } = await import("@/lib/github/access");
  const { mintInstallationToken, revokeInstallationToken } =
    await import("@/lib/github/app");
  const { getUserGitHubToken } = await import("@/lib/github/token");

  const sandbox = await connectSandbox(params.sandboxState, {
    createIfMissing: false,
    resume: false,
  });
  if (!sandbox.setGitHubAuthToken) {
    return {
      success: false,
      error:
        "This sandbox doesn't support secure GitHub CLI credential brokering.",
    };
  }

  let authToken: string | null = null;
  let shouldRevokeToken = false;

  // 1. Prefer a short-lived repo-scoped GitHub App installation token when a repo is connected.
  if (params.repoOwner && params.repoName) {
    const access = await verifyRepoAccess({
      userId: params.userId,
      owner: params.repoOwner,
      repo: params.repoName,
    }).catch(() => ({ ok: false as const }));
    if (access.ok) {
      const scoped = await mintInstallationToken({
        installationId: access.installationId,
        repositoryIds: [access.repositoryId],
        permissions: {
          contents: "write",
          issues: "write",
          pull_requests: "write",
          actions: "write",
          checks: "write",
          statuses: "write",
          workflows: "write",
        },
      }).catch(() => null);
      if (scoped?.token) {
        authToken = scoped.token;
        shouldRevokeToken = true;
      }
    }
  }

  // 2. Fall back to the user's connected GitHub OAuth token (works even with NO repo connected).
  if (!authToken) {
    authToken = await getUserGitHubToken(params.userId);
  }

  // 3. Fall back to a user API key locked to github.com / api.github.com.
  let usedSecretFallback = false;
  if (!authToken) {
    authToken = await findUserGithubSecretToken(params.userId);
    if (authToken) {
      usedSecretFallback = true;
    }
  }

  if (!authToken) {
    return {
      success: false,
      error:
        "No GitHub credentials available. Connect GitHub in Settings or add a GitHub API key locked to api.github.com.",
    };
  }

  const repoEnv =
    params.repoOwner && params.repoName
      ? `GH_REPO=${params.repoOwner}/${params.repoName} `
      : "";
  const command = `${ENSURE_GH_CLI_INSTALLED}; export PATH="$HOME/.local/bin:$PATH"; ${repoEnv}gh ${params.args}`;

  const runWithToken = async (token: string) => {
    const res = await withTemporaryGitHubAuth(sandbox, token, () =>
      sandbox.exec(command, params.workingDirectory, 120000),
    );
    const redact = (text: string) =>
      text ? text.split(token).join("[REDACTED]") : text;
    return {
      success: res.success,
      exitCode: res.exitCode,
      stdout: redact(res.stdout),
      stderr: redact(res.stderr),
    };
  };

  const tokenToUse = authToken;
  try {
    let execResult = await runWithToken(tokenToUse);

    // If a repo-scoped installation token failed with auth/scope error
    // (e.g. accessing another repo or user endpoint), retry once with the
    // user's connected GitHub OAuth token.
    const isAuthOrScopeError = (r: {
      success: boolean;
      stderr: string;
      stdout: string;
    }) =>
      !r.success &&
      /bad credentials|invalid credentials|authentication failed|401|resource not accessible by integration/i.test(
        `${r.stderr}\n${r.stdout}`,
      );

    if (isAuthOrScopeError(execResult) && shouldRevokeToken) {
      const userOAuthToken = await getUserGitHubToken(params.userId);
      if (userOAuthToken && userOAuthToken !== tokenToUse) {
        execResult = await runWithToken(userOAuthToken);
      }
    }

    // If the GitHub App token is still blocked by integration repo scope
    // (e.g. opening a PR on an external upstream repo), fall back to a
    // user-configured GitHub PAT in Settings -> Secrets.
    if (isAuthOrScopeError(execResult) && !usedSecretFallback) {
      const secretToken = await findUserGithubSecretToken(params.userId);
      if (secretToken && secretToken !== tokenToUse) {
        execResult = await runWithToken(secretToken);
      }
    }

    if (
      !execResult.success &&
      /resource not accessible by integration/i.test(
        `${execResult.stderr}\n${execResult.stdout}`,
      )
    ) {
      return withoutUndefined({
        ...execResult,
        error: INTEGRATION_SCOPE_ERROR_HINT,
      });
    }

    return withoutUndefined(execResult);
  } finally {
    if (shouldRevokeToken) {
      await revokeInstallationToken(tokenToUse).catch((error) =>
        console.warn(
          "[performAgentGithubCli] failed to revoke installation token:",
          error,
        ),
      );
    }
  }
}

/**
 * Generic Vercel REST API passthrough for the agent's `vercel_api`
 * tool, as its own step -- same reasoning as
 * performAgentGithubApiRequest above, mirrored for Vercel. Unlike
 * performAgentVercelCli, this never touches the sandbox at all: it's a
 * plain authenticated fetch to api.vercel.com from inside the step,
 * using the same per-user OAuth token (auto-refreshed by better-auth)
 * as the CLI tool. Useful for structured JSON reads/writes the CLI
 * doesn't expose cleanly -- full deployment/build metadata, edge
 * config, webhooks, some project settings.
 */
async function performAgentVercelApiRequest(params: {
  userId: string;
  method: string;
  path: string;
  // NOT optional -- see performAgentGithubApiRequest above: an undefined
  // step argument is unserializable and fatal, so callers pass `?? {}`.
  params: Record<string, unknown>;
}): Promise<VercelApiResult> {
  "use step";

  const { getUserVercelToken, refreshUserVercelToken, isVercelAuthFailure } =
    await import("@/lib/vercel/token");

  const token = await getUserVercelToken(params.userId);
  if (!token) {
    return {
      success: false,
      error:
        "No usable Vercel access token. Connect or reconnect Vercel in Settings → Accounts. Repeated retries will not repair credentials; continue the rest of the task without Vercel.",
    };
  }

  const rawPath = params.path.trim().replace(/^\/+/, "");
  const url = new URL(`https://api.vercel.com/${rawPath}`);

  const method = params.method.toUpperCase();
  const bodyMethods = new Set(["POST", "PATCH", "PUT"]);
  let body: string | undefined;

  if (params.params) {
    if (bodyMethods.has(method)) {
      body = JSON.stringify(params.params);
    } else {
      for (const [key, value] of Object.entries(params.params)) {
        url.searchParams.set(key, String(value));
      }
    }
  }

  const send = (bearer: string) =>
    fetch(url.toString(), {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body } : {}),
    });

  try {
    let response = await send(token);
    let text = await response.text();

    // Expired/revoked OAuth token -> refresh once and retry transparently.
    if (isVercelAuthFailure({ status: response.status, text })) {
      const refreshed = await refreshUserVercelToken(params.userId);
      if (refreshed && refreshed !== token) {
        response = await send(refreshed);
        text = await response.text();
      }
      if (isVercelAuthFailure({ status: response.status, text })) {
        return {
          success: false,
          status: response.status,
          error:
            "Vercel rejected the credentials after the bounded refresh attempt. Reconnect Vercel in Settings → Accounts before retrying.",
        };
      }
    }

    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        // Non-JSON response -- keep the raw text.
        data = text;
      }
    }

    return withoutUndefined({
      success: response.ok,
      status: response.status,
      data,
    });
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error ? error.message : "Vercel API request failed",
    };
  }
}

/** Only verified terminal output may reach a managed finalizer. Current typed
 * reviews require a local typed receipt; legacy text parsing remains in the
 * existing finalizer for older pinned workflows and custom mentions. */
function selectManagedTerminalText(params: {
  completionOutcome: TurnCompletionOutcome;
  reply: WebAgentUIMessage;
  usesReviewSubmission: boolean;
  verifiedReviewSubmissionText: string | null;
}): string {
  if (
    params.completionOutcome !== "succeeded" ||
    params.reply.metadata?.creditExhausted ||
    params.reply.metadata?.windowExhausted ||
    params.reply.metadata?.turnSpendCapped ||
    (params.verifiedReviewSubmissionText === null &&
      params.reply.metadata?.lastStepFinishReason &&
      params.reply.metadata.lastStepFinishReason !== "stop")
  )
    return "";
  if (params.usesReviewSubmission)
    return params.verifiedReviewSubmissionText ?? "";
  return extractReviewFinalText(params.reply.parts);
}

async function verifyStagedSegmentAdmissionStep(input: {
  userId: string;
  sessionId: string;
  chatId: string;
  workflowRunId: string;
  assistantId: string;
  sourceRunId: string;
  intentId: string;
  nextStepOffset: number;
  launchPayload?: Omit<Options, "segmentHandoffIntentId">;
  launchDigest?: string;
}): Promise<{
  state: "waiting" | "denied" | "admitted";
  launchDigest?: string;
}> {
  "use step";
  const { durableSegmentHandoffEnabled } =
    await import("@/lib/chat/segment-handoff-gate");
  if (!durableSegmentHandoffEnabled()) return { state: "denied" };
  try {
    const { segmentLaunchDigest, verifySegmentSuccessorAdmission } =
      await import("@/lib/db/segment-handoff-intent");
    const launchDigest = input.launchPayload
      ? segmentLaunchDigest(input.launchPayload)
      : input.launchDigest;
    if (!launchDigest) return { state: "denied" };
    const state = await verifySegmentSuccessorAdmission({
      ...input,
      launchDigest,
    });
    return { state, launchDigest };
  } catch {
    return { state: "waiting" };
  }
}

export async function runAgentWorkflow(options: Options) {
  "use workflow";

  const { workflowRunId } = getWorkflowMetadata();
  // The staged occurrence path is hard-off. Marked or malformed marked
  // launches must never fall through into legacy history, stream ownership,
  // billing, model or tool execution. Unmarked compatibility stays exact.
  if (
    classifyManagedOccurrenceRunEntry(options, workflowRunId).kind !== "legacy"
  )
    return;
  const ownerFirstPreflight = options.startupPreflightOrdering !== undefined;
  if (ownerFirstPreflight) {
    const incoming = options.messages.at(-1);
    // Only a fresh direct user turn with no prior preparation may opt into
    // this dormant seam. Continuations and managed producers use their own
    // admission contracts. Never let a malformed marker fall back to legacy.
    if (
      options.startupPreflightOrdering !== "owner-first-v1" ||
      options.inputMessagesPersisted ||
      options.isContinuationSegment ||
      options.previousWorkflowRunId !== undefined ||
      options.segmentHandoffIntentId !== undefined ||
      options.unattended ||
      options.automationId ||
      options.automationRunId ||
      options.prReviewRunId ||
      options.readOnlyGithub ||
      incoming?.role !== "user" ||
      !incoming.id
    )
      return;
    if (
      (await verifyStagedStartupPreflightGateStep({
        userId: options.userId,
        sessionId: options.sessionId,
        chatId: options.chatId,
        workflowRunId,
        userMessageId: incoming.id,
      })) !== true
    )
      return;
  }
  const writable = getWritable<UIMessageChunk>();

  let admittedSegmentDigest: string | undefined;
  if (options.segmentHandoffIntentId !== undefined) {
    // A staged child may start before the predecessor's app binding commits.
    // It has no permission to read history, claim stream or perform model /
    // tool work until the exact durable app intent admits this run.
    if (
      !options.segmentHandoffIntentId ||
      !options.isContinuationSegment ||
      !options.previousWorkflowRunId ||
      !options.assistantId ||
      options.stepOffset === undefined
    )
      return;
    let admitted = false;
    let launchDigest: string | undefined;
    const { segmentHandoffIntentId: _, ...launchPayload } = options;
    for (let n = 0; n < 15; n++) {
      const result = await verifyStagedSegmentAdmissionStep({
        userId: options.userId,
        sessionId: options.sessionId,
        chatId: options.chatId,
        workflowRunId,
        assistantId: options.assistantId,
        sourceRunId: options.previousWorkflowRunId,
        intentId: options.segmentHandoffIntentId,
        nextStepOffset: options.stepOffset,
        ...(launchDigest ? { launchDigest } : { launchPayload }),
      });
      launchDigest = result.launchDigest ?? launchDigest;
      if (result.state === "admitted") {
        admitted = true;
        break;
      }
      if (result.state === "denied") return;
      await sleep("1s");
    }
    if (!admitted || !launchDigest) return;
    admittedSegmentDigest = launchDigest;
  }

  const resolvedMessages =
    options.isContinuationSegment && options.messages.length === 0
      ? await loadContinuationMessagesStep(options.chatId)
      : options.messages;

  const isPersistedContinuation =
    options.isContinuationSegment && options.messages.length === 0;
  const continuationOrigin = isPersistedContinuation
    ? selectPersistedContinuationOrigin(
        resolvedMessages,
        options.assistantId,
        options.continuationOriginUserId,
      )
    : undefined;
  const observedOriginPolicy = continuationOrigin
    ? classifyContinuationOriginPolicy(continuationOrigin)
    : undefined;
  const originPolicyConfirmed =
    observedOriginPolicy !== undefined &&
    (options.continuationOriginUserId === undefined &&
    options.continuationOriginPolicy === undefined
      ? // Old unmarked handoffs cannot attest Build permission. Only the
        // read-only Plan policy is safe to retain from direct adjacency.
        observedOriginPolicy.planMode === true
      : typeof options.continuationOriginUserId === "string" &&
        matchesContinuationOriginPolicy(
          observedOriginPolicy,
          options.continuationOriginPolicy,
        ));
  if (
    isPersistedContinuation &&
    (!continuationOrigin || !originPolicyConfirmed)
  ) {
    // No authenticated original user turn: stop before claim/preflight so
    // no model or sandbox action proceeds under a guessed write policy.
    // The predecessor may already have transferred this exact stream slot.
    // Clear only this child's ownership and billing lease, never a successor.
    await Promise.allSettled([
      clearActiveStream(options.chatId, workflowRunId),
      releaseUserBillingTurnStep(options.userId, workflowRunId),
      closeStream(writable),
    ]);
    throw new Error("Continuation turn origin could not be confirmed");
  }
  // An admitted continuation still owns only its active assistant's turn.
  // A later queued user row must not enter its model projection or policy.
  const effectiveMessages = isPersistedContinuation
    ? resolvedMessages
        .slice(
          0,
          resolvedMessages.findIndex((m) => m.id === options.assistantId) + 1,
        )
        .filter((m) => !isPersistedAssistantCompactionNotice(m))
    : effectiveCompactionHistory(resolvedMessages);
  const latestMessage = selectContinuationAssistant(
    effectiveMessages,
    options.isContinuationSegment ? options.assistantId : undefined,
  );

  if (latestMessage == null) {
    throw new Error("runAgentWorkflow requires at least one message");
  }

  let assistantId =
    latestMessage.role === "assistant" &&
    !latestMessage.metadata?.isCompactionNotice
      ? latestMessage.id
      : (options.assistantId ?? generateWorkflowMessageId());

  // Observe rejection immediately while the run claims the stream slot.
  // The owning run checks it before any inference or sandbox work.
  const startInputMessagesPersist = () =>
    options.inputMessagesPersisted || options.isContinuationSegment
      ? Promise.resolve({ ok: true } as const)
      : persistInputMessages(options.chatId, resolvedMessages).then(
          () => ({ ok: true }) as const,
          (error: unknown) => ({ ok: false, error }) as const,
        );
  const preclaimInput = ownerFirstPreflight
    ? undefined
    : startInputMessagesPersist();
  const initialTeamRoleModels =
    options.teamRoleModels ?? options.agentOptions?.teamRoleModels;
  const latestPromptText = Array.isArray(latestMessage.parts)
    ? latestMessage.parts
        .filter(
          (part): part is { type: "text"; text: string } =>
            part.type === "text" && typeof part.text === "string",
        )
        .map((part) => part.text)
        .join("\n")
    : "";
  const continuationModel =
    options.isContinuationSegment && options.modelId
      ? {
          modelId: options.modelId,
          ...(options.selectedModelId !== undefined
            ? { selectedModelId: options.selectedModelId }
            : {}),
        }
      : undefined;
  const startModelRuntime = () =>
    resolveChatModelRuntime({
      userId: options.userId,
      sessionId: options.sessionId,
      chatId: options.chatId,
      requestUrl: options.requestUrl,
      authSession: options.authSession,
      workflowRunId,
      ...(latestPromptText ? { latestPromptText } : {}),
      ...(!options.isContinuationSegment &&
      latestMessage.role === "user" &&
      !options.unattended &&
      !options.prReviewRunId &&
      !options.automationRunId &&
      !options.automationId &&
      !options.readOnlyGithub
        ? {
            observeInitialAutoDecision: true as const,
            ...(!options.agentOptions?.model
              ? { allowNativeSnapPilot: true as const }
              : {}),
          }
        : {}),
      ...(continuationModel ? { continuationModel } : {}),
      ...(options.isContinuationSegment && options.modelCreditTariff
        ? { modelCreditTariff: options.modelCreditTariff }
        : {}),
      ...(options.isContinuationSegment && !options.modelCreditTariff
        ? { legacyContinuation: true }
        : {}),
      ...(options.overrideModelId !== undefined
        ? { overrideModelId: options.overrideModelId }
        : {}),
      ...(options.overrideReasoningEffort !== undefined
        ? { overrideReasoningEffort: options.overrideReasoningEffort }
        : {}),
      ...(initialTeamRoleModels && Object.keys(initialTeamRoleModels).length > 0
        ? { teamRoleModels: initialTeamRoleModels }
        : {}),
    });
  const preclaimModel = ownerFirstPreflight ? undefined : startModelRuntime();
  // Self-register the workflow before agent-loop work. The dormant marked
  // protocol also defers the effectful input/model preflight until this claim.
  // Legacy unmarked histories preserve their original preflight ordering.
  // Self-register this workflow's runId onto the chat.
  // The HTTP POST handler also writes this (via compareAndSetChatActiveStreamId
  // after `start()` returns), but that write is best-effort and can be lost
  // when the client disconnects early and the function is torn down before
  // it runs. Persisting from inside the workflow guarantees that as long as
  // the workflow is running, the chat row points at it and the client can
  // resume on refresh.
  const userMessageMarker =
    latestMessage.role === "user"
      ? {
          id: latestMessage.id,
          text: (latestMessage.parts ?? [])
            .map((part) =>
              part.type === "text" && "text" in part ? String(part.text) : "",
            )
            .filter(Boolean)
            .join("\n")
            .slice(0, 4000),
        }
      : undefined;

  const activeStreamClaimPromise = claimActiveStream(
    options.chatId,
    workflowRunId,
    writable,
    assistantId,
    options.previousWorkflowRunId,
    userMessageMarker ?? null,
    ...(options.segmentHandoffIntentId && admittedSegmentDigest
      ? [
          {
            userId: options.userId,
            sessionId: options.sessionId,
            assistantId: options.assistantId!,
            sourceRunId: options.previousWorkflowRunId!,
            intentId: options.segmentHandoffIntentId,
            nextStepOffset: options.stepOffset!,
            launchDigest: admittedSegmentDigest,
          },
        ]
      : []),
  );
  const activeStreamClaim = await activeStreamClaimPromise;
  if (activeStreamClaim === "conflict") {
    // Another workflow claimed the slot (or the chat was already stopped)
    // while this run was queued or starting. Do not enter the agent loop;
    // legacy input persistence and model-selection preflight may already
    // have started; the dormant marked path defers both.
    await Promise.allSettled([
      preclaimInput,
      preclaimModel,
      cancelWorkflowRunStep(workflowRunId).catch(() => {}),
      releaseUserBillingTurnStep(options.userId, workflowRunId).catch(() => {}),
    ]);
    await closeStream(writable);
    return;
  }

  if (
    activeStreamClaim === "error" ||
    (ownerFirstPreflight && activeStreamClaim !== "claimed")
  ) {
    // No positive stream ownership receipt, so never enter the agent loop,
    // persist agent-loop assistant output, or run sandbox tools. Settle any
    // already-started legacy effectful preflight before releasing this run's
    // exact billing slot; marked owner-first preflight has not started.
    // Unlike conflict cancellation, throw a terminal failure only after
    // local cleanup; self-cancellation could interrupt that cleanup.
    await Promise.allSettled([preclaimInput, preclaimModel]);
    await releaseUserBillingTurnStep(options.userId, workflowRunId).catch(
      () => {},
    );
    await closeStream(writable).catch(() => {});
    throw new Error("Chat run ownership could not be confirmed. Try again.");
  }

  const inputMessagesPersistPromise =
    preclaimInput ?? startInputMessagesPersist();
  const modelRuntimePromise = preclaimModel ?? startModelRuntime();

  let selectedModelId: string | undefined =
    options.selectedModelId ?? undefined;
  let modelId: string | undefined = options.modelId ?? undefined;

  let pendingAssistantResponse: WebAgentUIMessage =
    latestMessage.role === "assistant"
      ? {
          ...latestMessage,
          metadata: withModelMetadata(
            latestMessage.metadata,
            selectedModelId,
            modelId,
          ),
          parts: [...latestMessage.parts],
        }
      : {
          role: "assistant",
          id: assistantId,
          parts: [],
          metadata: withModelMetadata(undefined, selectedModelId, modelId),
        };

  let originalMessagesForStep: WebAgentUIMessage[] = [latestMessage];

  const runStartedAt = new Date();
  let previousResponseMessage =
    latestMessage.role === "assistant" ? latestMessage : undefined;
  const stepTimings: WorkflowRunStepTiming[] = [];
  let wasAborted = false;
  let wasTimedOut = false;
  let exhaustedMaxSteps = false;
  const stepBudgetNotice =
    "This turn reached its step limit before finishing. Saved progress is available; send a follow-up to continue.";
  const compactionUnconfirmedNotice =
    "Context compaction could not be confirmed. Saved progress is available; send a follow-up to continue.";
  const settlementUnconfirmedNotice =
    "Billing could not be confirmed. This run stopped; saved progress is available.";
  let managedTerminalStepAttempted = false;
  const usesReviewSubmission = Boolean(
    options.prReviewRunId && !options.isMentionCustomTask,
  );
  let verifiedReviewSubmissionText: string | null = null;
  let invalidReviewSubmission = false;
  let reviewSubmissionDiagnostic: ReviewSubmissionDiagnostic | undefined;
  const invalidReviewSubmissionNotice =
    "The review submission was invalid. Nothing was posted to GitHub.";
  let managedMissingTerminalNotice: string | undefined;
  let automationReportedFailureText: string | undefined;
  let knownTerminalFailureNotice: string | undefined;
  let continuedToNextSegment = false;
  let lostStreamOwnership = false;
  let managedClosureSettledOriginRunId: string | undefined;
  let managedClosureRechecks = 0;
  let totalUsage: LanguageModelUsage | undefined;
  let finalFinishReason: FinishReason | undefined;
  let completionOutcome: TurnCompletionOutcome = "incomplete";
  let terminalStopCause: WorkflowStopCause | undefined;
  let streamClosed = false;
  let didPersistFinalCompletion = false;
  let didReconcileSessionStatus = false;
  let didRecordWorkflowTelemetry = false;
  let snapTrainingOriginUserMessageId: string | undefined;
  let skipSandboxLifecycle = false;
  let workflowStatus: WorkflowRunStatus = "completed";
  let caughtError: unknown;
  let setupBlockedReason: string | undefined;
  let isRepeatFailure = false;
  let sandboxState: SandboxState | undefined;
  let shouldRefreshCachedDiff = false;
  let lastWorkspaceBackupAtMs = Date.now() - 60_000;
  let lastWorkspaceBackupToolCount = 0;
  const MID_TURN_BACKUP_INTERVAL_MS = 60 * 1000;

  const telemetry = new WorkflowTelemetryTracker({
    workflowRunId,
    chatId: options.chatId,
    sessionId: options.sessionId,
    userId: options.userId,
    segmentIndex: options.stepOffset ?? 0,
    startedAtMs: Date.now(),
  });

  try {
    const inputPersistence = await inputMessagesPersistPromise;
    if (!inputPersistence.ok) {
      await modelRuntimePromise.catch(() => {});
      throw inputPersistence.error;
    }

    // Resolve plan/model/billing eligibility BEFORE provisioning any sandbox VM
    // or fetching the gateway catalog. If the turn is blocked (e.g. a Free-plan
    // user sending to a paid model, exhausted credits, or capacity gate), stop
    // immediately with the notice as the assistant's reply instead of waiting on
    // sandbox startup.
    // Start read-only bootstrap lookups (Vercel/GitHub links, compaction
    // checkpoint, model pricing catalog, user prefs) concurrently with
    // model/billing resolution instead of waiting until after it completes.
    const turnBootstrapPromise = prepareTurnBootstrapStep({
      userId: options.userId,
      chatId: options.chatId,
    });
    const modelRuntime = await modelRuntimePromise;
    if ("blockedNotice" in modelRuntime) {
      const notice = modelRuntime.blockedNotice;
      setupBlockedReason = notice;
      skipSandboxLifecycle = true;
      await turnBootstrapPromise.catch(() => {});
      await inputMessagesPersistPromise.catch(() => {});
      // Re-admission can happen while continuing an assistant with useful
      // persisted work. Keep that exact output and add a typed notice in
      // metadata. A new empty turn gets the notice as its only text.
      const hasPriorParts = pendingAssistantResponse.parts.length > 0;
      const blockedCode = modelRuntime.blockedCode ?? "SETUP_BLOCKED";
      const setupReceipt = hasPriorParts
        ? null
        : createSyntheticTerminalTextReceipt(
            workflowRunId,
            "setup-blocked",
            notice,
          );
      pendingAssistantResponse = {
        ...pendingAssistantResponse,
        parts: setupReceipt
          ? [syntheticTerminalTextPart(setupReceipt)]
          : pendingAssistantResponse.parts,
        metadata: {
          ...pendingAssistantResponse.metadata,
          syntheticTerminalText: setupReceipt,
          turnErrorCode: blockedCode,
          ...(hasPriorParts ? { turnError: notice } : {}),
        },
      };
      await sendSetupBlockedNotice(
        writable,
        notice,
        blockedCode,
        hasPriorParts,
        setupReceipt,
      );
      const committed = await persistFinalAssistantMessage(
        options.chatId,
        pendingAssistantResponse,
        workflowRunId,
      );
      if (committed === false) {
        lostStreamOwnership = true;
        workflowStatus = "aborted";
        return;
      }
      didPersistFinalCompletion = true;
      return;
    }

    if (
      activeStreamClaim === "claimed" &&
      latestMessage.role === "user" &&
      modelRuntime.autoDecisionObservation
    ) {
      await recordAutoDecisionObservationStep({
        userId: options.userId,
        sessionId: options.sessionId,
        chatId: options.chatId,
        userMessageId: latestMessage.id,
        assistantMessageId: assistantId,
        workflowRunId,
        observation: modelRuntime.autoDecisionObservation,
      }).catch(() => {});
    }

    if (
      activeStreamClaim === "claimed" &&
      latestMessage.role === "user" &&
      !options.agentOptions?.model &&
      !(
        typeof modelRuntime.agentOptions.model === "object" &&
        modelRuntime.agentOptions.model?.gatewayConfig
      ) &&
      modelRuntime.snapPilotState
    ) {
      snapTrainingOriginUserMessageId = latestMessage.id;
      await runSnapRuntimeShadowStep(
        {
          userId: options.userId,
          sessionId: options.sessionId,
          chatId: options.chatId,
          userMessageId: latestMessage.id,
          assistantMessageId: assistantId,
          workflowRunId,
          baselineModelId: modelRuntime.modelId,
        },
        modelRuntime.snapPilotState,
      ).catch(() => {});
    }

    // AGENT-FIRST (owner 2026-09-19): the model turn must start -- and be
    // able to finish -- whether or not the workspace came up. This used to be
    // awaited unconditionally before the first agent step, so any
    // provisioning failure, timeout, or migration wait killed the turn
    // outright and the user got no reply at all.
    //
    // resolveChatSandboxRuntime never provisions. A workspace tool or
    // explicit workspace action starts the machine only when needed via
    // sandboxLifecycleHooks.beforeCommand()'s live-state gate. A missing
    // workspace therefore cannot prevent a normal answer.
    const managedReviewScope =
      options.prReviewRunId &&
      !options.isMentionCustomTask &&
      !options.automationRunId
        ? {
            prReviewRunId: options.prReviewRunId,
            userId: options.userId,
            sessionId: options.sessionId,
            chatId: options.chatId,
            workflowRunId,
            originWorkflowRunId: options.isContinuationSegment
              ? (options.managedReviewOriginRunId ??
                options.previousWorkflowRunId ??
                workflowRunId)
              : workflowRunId,
          }
        : undefined;
    const resolveRuntime = () =>
      resolveChatSandboxRuntime({
        userId: options.userId,
        sessionId: options.sessionId,
        ...(options.sandboxFreeOnly ? { sandboxFreeOnly: true } : {}),
        ...(managedReviewScope ? { managedReview: managedReviewScope } : {}),
      });
    let runtimePromise = resolveRuntime();
    // A joined, owner-scoped database closure is a deliberate cancellation,
    // not a sandbox setup failure. Consume it before converting messages or
    // calling a model. Interactive/automation paths retain parallel startup.
    if (managedReviewScope) {
      for (;;) {
        const reviewRuntime = await runtimePromise.catch(async (error) => {
          await turnBootstrapPromise.catch(() => {});
          throw error;
        });
        if (reviewRuntime.cancelledReason !== "managed_pr_closed") break;
        let settled: Awaited<ReturnType<typeof settleManagedReviewClosureStep>>;
        try {
          settled = await settleManagedReviewClosureStep(managedReviewScope, {
            costUsd: pendingAssistantResponse.metadata?.totalMessageCost ?? 0,
            durationMs: Math.max(
              0,
              Date.now() -
                (options.originTurnStartedAt ?? runStartedAt.getTime()),
            ),
          });
        } catch (error) {
          lostStreamOwnership = true;
          throw error;
        }
        if (settled === "not_closed") {
          if (++managedClosureRechecks > 3)
            throw new Error("PR closure kept changing during cancellation");
          // Reopen won the race: resolve the newly current session rather
          // than falsely cancelling it. No model request has started.
          runtimePromise = resolveRuntime();
          continue;
        }
        if (settled === "ownership_conflict") {
          lostStreamOwnership = true;
          await clearActiveStream(options.chatId, workflowRunId).catch(
            () => {},
          );
        } else
          managedClosureSettledOriginRunId =
            managedReviewScope.originWorkflowRunId;
        workflowStatus = "aborted";
        skipSandboxLifecycle = true;
        await Promise.all([
          turnBootstrapPromise.catch(() => {}),
          releaseUserBillingTurnStep(options.userId, workflowRunId).catch(
            () => {},
          ),
        ]);
        await sendFinish(writable)
          .then(() => closeStream(writable))
          .catch(() => {});
        streamClosed = true;
        didPersistFinalCompletion = true;
        return;
      }
    }
    // turnBootstrapPromise already started in parallel with modelRuntimePromise above.
    const vercelConnectedPromise = turnBootstrapPromise.then(
      (b) => b.vercelConnected,
    );
    const githubConnectedPromise = turnBootstrapPromise.then(
      (b) => b.githubConnected,
    );
    const checkpointPromise = turnBootstrapPromise.then((b) => b.checkpoint);
    const verifiedProjectionHistory =
      options.isContinuationSegment && options.previousWorkflowRunId
        ? restoreContinuationModelProjection({
            projection: options.continuationModelProjection,
            history: effectiveMessages,
            assistantId: options.assistantId,
          })
        : undefined;
    let pendingContinuationCandidate =
      verifiedProjectionHistory && options.continuationModelProjection
        ? {
            fingerprint: options.continuationModelProjection.contextFingerprint,
            modelMessages: verifiedProjectionHistory,
          }
        : undefined;
    // Reconstruct the normal context even if a candidate exists. Only the
    // actual prepared provider/system/tool configuration can adopt it.
    const modelMessagesPromise: Promise<{
      modelMessages: ModelMessage[];
      workspaceImages: WorkspaceImageReference[];
    }> = (async () => {
      const checkpoint = await checkpointPromise;
      const restored = restoreCheckpointHistory(effectiveMessages, checkpoint);
      const uiMessagesForConversion = restored.messages;
      const checkpointPrefix: ModelMessage | undefined = restored.summary
        ? {
            role: "user",
            content: [
              {
                type: "text",
                text: `<compaction-checkpoint>\n${restored.summaryIsAdvisory ? "[Legacy checkpoint; its coverage is unknown. Treat the raw history as authoritative. Do not repeat already completed tool actions. This summary is not a new user request.]\n" : ""}${restored.summary}\n</compaction-checkpoint>`,
              },
            ],
          }
        : undefined;
      const pendingImageAttachments = extractPendingImageAttachments(
        uiMessagesForConversion,
      );
      const workspaceImages = pendingImageAttachments.length
        ? await planWorkspaceImageReferences({
            chatId: options.chatId,
            images: pendingImageAttachments,
          })
        : [];
      const catalog = await turnBootstrapPromise;
      const declared = catalog.modelCostCatalog.find(
        (m) => m.id === modelRuntime.modelId,
      )?.capabilities;
      const directLatest =
        !declared?.length ||
        declared.some((cap) =>
          /^(vision|image|image_input|image-input|multimodal)$/i.test(cap),
        );
      const projected = workspaceImages.length
        ? replaceImageAttachmentsWithPaths(
            uiMessagesForConversion,
            workspaceImages,
            directLatest,
          )
        : uiMessagesForConversion;
      const converted = await convertMessages(projected);

      if (checkpointPrefix) {
        while (converted.length > 0 && converted[0]?.role === "tool") {
          converted.shift();
        }
        const combined = [checkpointPrefix, ...converted];
        stripDanglingToolCalls(combined);
        return { modelMessages: combined, workspaceImages };
      }

      stripDanglingToolCalls(converted);
      return { modelMessages: converted, workspaceImages };
    })();

    const [
      ,
      turnBootstrap,
      runtime,
      messageProjection,
      ,
      vercelConnected,
      githubConnected,
    ] = await Promise.all([
      activeStreamClaimPromise,
      turnBootstrapPromise,
      runtimePromise,
      modelMessagesPromise,
      inputMessagesPersistPromise,
      vercelConnectedPromise,
      githubConnectedPromise,
    ]);
    // Count the bootstrap step when its result is consumed, not when the
    // parallel promise was created (which also spanned model/billing wait).
    telemetry.recordStep("prepareTurnBootstrapStep");
    const { modelCostCatalog, compactionThreshold: userCompactionThreshold } =
      turnBootstrap;
    const { modelMessages, workspaceImages } = messageProjection;

    selectedModelId = options.selectedModelId ?? modelRuntime.selectedModelId;
    modelId = continuationModel
      ? modelRuntime.modelId
      : (options.modelId ?? modelRuntime.modelId);
    let remainingBalanceCents = modelRuntime.startingBalanceCents;
    let remainingWindowBudgetCents = modelRuntime.windowBudgetCents;
    let billedTurnSpendMicros = options.isContinuationSegment
      ? (options.billedTurnSpendMicros ??
        Math.ceil(
          (pendingAssistantResponse.metadata?.totalMessageCost ?? 0) *
            1_000_000,
        ))
      : 0;
    let creditExhausted = false;
    let windowExhausted = false;
    let turnSpendCapped = false;
    pendingAssistantResponse = {
      ...pendingAssistantResponse,
      metadata: withModelMetadata(
        pendingAssistantResponse.metadata,
        selectedModelId,
        modelId,
      ),
    };

    const hasRepo = Boolean(runtime?.repoOwner && runtime?.repoName);
    // NOTE: `github` here is intentionally the serializable-only shape
    // (no `commitAndPush` closure) -- see WorkflowAgentOptions above.
    // The real closure is rebuilt inside runAgentStep, right before it's
    // needed, so it never has to cross a workflow-step serialization
    // boundary.
    // Preference wins by default; an explicit trigger phrase in this
    // turn's latest user message can only turn it ON, never off -- so a
    // user with the preference disabled can still opt in per-turn, but
    // there's no way to accidentally disable someone else's standing
    // preference via message text.
    const latestUserMessage =
      continuationOrigin ??
      [...options.messages].toReversed().find((m) => m.role === "user") ??
      latestMessage;
    const originPolicy = classifyContinuationOriginPolicy(
      latestUserMessage,
      continuationOrigin ?? latestMessage,
    );
    const guidedFrontendWorkflow =
      modelRuntime.guidedFrontendWorkflowEnabled || originPolicy.guidedTrigger;
    const planMode = originPolicy.planMode;
    const mergedTeamRoleModels = {
      ...modelRuntime.agentOptions.teamRoleModels,
      ...options.agentOptions?.teamRoleModels,
    };
    // The request history is immutable for this workflow segment. Keep its
    // bounded ordered prefix locally; only the pending assistant changes per
    // step. Do not send the Map itself through a Workflow step boundary.
    const initialSubagentHistoryMap = collectSubagentMessageHistory(
      options.messages,
    );
    const initialSubagentHistory = Object.fromEntries(
      initialSubagentHistoryMap,
    );

    const agentOptions: WorkflowAgentOptions = {
      ...modelRuntime.agentOptions,
      ...options.agentOptions,
      promptCacheKey: options.chatId,
      ...(Object.keys(initialSubagentHistory).length > 0
        ? { subagentMessageHistory: initialSubagentHistory }
        : {}),
      // The gateway's live catalog is the single runtime source of truth
      // for model context windows. Pass it into the agent selection so
      // prepareStep/auto-compaction never falls back to a stale hardcoded
      // window when a newly-added gateway model has its metadata set.
      model: attachLiveModelContextWindow(
        continuationModel
          ? modelRuntime.agentOptions.model
          : (options.agentOptions?.model ?? modelRuntime.agentOptions.model),
        modelCostCatalog,
      ),
      ...(options.agentOptions?.subagentModel !== undefined ||
      modelRuntime.agentOptions.subagentModel !== undefined
        ? {
            subagentModel: attachLiveModelContextWindow(
              options.agentOptions?.subagentModel ??
                modelRuntime.agentOptions.subagentModel,
              modelCostCatalog,
            ),
          }
        : {}),
      ...(Object.keys(mergedTeamRoleModels).length > 0
        ? { teamRoleModels: mergedTeamRoleModels }
        : {}),
      // Optional: absent when there is no live workspace this turn (see
      // runtimePromise above). Every workspace tool resolves its own
      // connection per call and recovers from the session's live state, so
      // a missing sandbox here degrades those tools -- never the turn.
      //
      // Optional fields are OMITTED rather than set to `undefined`: this
      // object becomes a `runAgentStep` argument, and the Workflow SDK
      // fails the run with a non-retryable SerializationError on an
      // `undefined` step argument value.
      ...(runtime?.workingDirectory && runtime.sandboxState
        ? {
            sandbox: {
              state: runtime.sandboxState,
              workingDirectory: runtime.workingDirectory,
              ...(runtime.currentBranch !== undefined
                ? { currentBranch: runtime.currentBranch }
                : {}),
              ...(runtime.environmentDetails !== undefined
                ? { environmentDetails: runtime.environmentDetails }
                : {}),
            },
          }
        : {}),
      ...(workspaceImages.length ? { workspaceImages } : {}),
      ...(runtime && runtime.skills.length > 0
        ? { skills: runtime.skills }
        : {}),
      ...(guidedFrontendWorkflow ? { guidedFrontendWorkflow: true } : {}),
      ...(planMode ? { planMode: true } : {}),
      ...(options.unattended ? { unattended: true } : {}),
      ...(options.prReviewRunId
        ? {
            unattendedPromptMode: options.isMentionCustomTask
              ? ("github_mention" as const)
              : ("pr_review" as const),
          }
        : options.readOnlyGithub
          ? { unattendedPromptMode: "review_followup" as const }
          : options.automationId
            ? {
                unattendedPromptMode: options.sandboxFreeOnly
                  ? ("automation_sandbox_free" as const)
                  : ("automation_sandbox" as const),
              }
            : {}),
      ...(options.sandboxFreeOnly ? { sandboxFreeOnly: true } : {}),
      ...(options.automationId ? { automationId: options.automationId } : {}),
      ...(managedReviewScope ? { managedReviewScope } : {}),
      ...(options.maxTurnSpendCents !== undefined
        ? { maxTurnSpendCents: options.maxTurnSpendCents }
        : {}),
      // Only surface the GitHub toolset when the user's account is
      // actually connected. `hasRepo` inside it stays false for a chat
      // with no linked repository -- the tool then gates per action
      // instead of blacking out the whole toolset, so github_api still
      // works account-wide (the whole point of decoupling it).
      ...(githubConnected || options.prReviewRunId || options.readOnlyGithub
        ? {
            github: {
              hasRepo,
              // Omitted when the session has no linked repository: an
              // explicit `undefined` here is not serializable as a step
              // argument and would fail the run.
              ...(runtime?.repoOwner ? { repoOwner: runtime.repoOwner } : {}),
              ...(runtime?.repoName ? { repoName: runtime.repoName } : {}),
              ...(options.readOnlyGithub || options.prReviewRunId
                ? { readOnly: true }
                : {}),
            },
          }
        : {}),
      vercel: {
        connected: vercelConnected,
      },
      // Workspace lifecycle control for the agent's `sandbox` tool.
      //
      // ONLY THE PLAIN DATA CROSSES HERE. The comment above this line used
      // to say "built from plain data" while the value below was seven
      // closures -- which is precisely what made the Workflow SDK fail the
      // run ("context step arguments / problematicValue undefined") the
      // first time a turn suspended mid-step. `runAgentStep` rebuilds the
      // real SandboxControlContext from this session id, inside the step.
      sandboxControl: {
        sessionId: options.sessionId,
      },
    };
    if (Object.keys(mergedTeamRoleModels).length === 0) {
      delete agentOptions.teamRoleModels;
    }
    // Startup metadata is not proof that this turn acquired a workspace.
    // Actual tool demand alone can populate sandboxState below.

    const modelMeta =
      typeof agentOptions.model === "object" && agentOptions.model !== null
        ? agentOptions.model
        : undefined;
    const activeModelKey = (modelId ?? selectedModelId ?? "").toLowerCase();
    const catalogModelMeta = activeModelKey
      ? modelCostCatalog.find(
          (m) =>
            m.id.toLowerCase() === activeModelKey ||
            m.id.toLowerCase().endsWith(`/${activeModelKey}`),
        )
      : undefined;
    const resolvedContextWindow =
      modelMeta?.contextWindow ?? catalogModelMeta?.context_window;
    let lastKnownInputTokens: number | undefined;
    let previousSpendPayload:
      | { bytes: number; modelId: string; inputTokens: number }
      | undefined;
    let lastPreparedContextFingerprint: string | undefined;
    let checkedUnmeasuredCompaction = false;
    const turnStartedAt = options.turnStartedAt ?? Date.now();
    const originTurnStartedAt = options.originTurnStartedAt ?? turnStartedAt;
    const autoContinueCount = options.autoContinueCount ?? 0;
    const planLimits = modelRuntime?.workflowRunLimits;
    const MAX_AUTO_CONTINUATIONS = planLimits?.maxAutoContinuations ?? 3;
    const effectiveMaxSteps =
      options.maxSteps !== undefined && planLimits?.maxSteps !== undefined
        ? Math.min(options.maxSteps, planLimits.maxSteps)
        : (options.maxSteps ?? planLimits?.maxSteps);
    const segmentStartedAt = Date.now();
    const stepOffset = options.stepOffset ?? 0;
    const segmentMaxSteps =
      options.segmentMaxSteps ?? DEFAULT_SEGMENT_MAX_STEPS;
    const segmentMaxDurationMs = options.segmentMaxDurationMs ?? 25 * 60 * 1000; // 25 min per segment
    const MAX_WORKFLOW_TURN_DURATION_MS =
      planLimits?.windowDurationMs ?? 4 * 60 * 60 * 1000;
    let lastConsecutiveToolSignature: string | undefined;
    let consecutiveIdenticalToolCount = 0;
    const MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS = 3;
    const MAX_CONSECUTIVE_ZERO_PROGRESS_TOOL_STEPS = 2;
    const loopGuard = new TurnLoopGuard();
    let consecutiveStepRecoveries = 0;
    let noOutputRetriesUsed = 0;
    let chatMarkedSleeping = false;
    // Cumulative retry deliveries across this workflow run; guards against
    // several separated recovery storms collectively exhausting the queue
    // delivery ceiling even though consecutiveStepRecoveries resets on success.
    let retryDeliveriesUsed = 0;
    let consecutiveZeroProgressToolSteps = 0;
    let explicitStopCause: WorkflowStopCause | null = null;

    // A continuation may resume after its newly resolved plan budget has
    // already been consumed. The loop would dispatch zero steps in that
    // case, but the previous segment's partial answer is not a completion.
    if (effectiveMaxSteps !== undefined && stepOffset >= effectiveMaxSteps) {
      exhaustedMaxSteps = true;
    }

    for (
      let step = 0;
      effectiveMaxSteps === undefined || stepOffset + step < effectiveMaxSteps;
      step++
    ) {
      if (Date.now() - turnStartedAt > MAX_WORKFLOW_TURN_DURATION_MS) {
        if (
          autoContinueCount < MAX_AUTO_CONTINUATIONS &&
          pendingAssistantResponse
        ) {
          telemetry.recordStep("continueAgentWorkflowSegmentStep");
          const continuationModelProjection = makeContinuationModelProjection({
            modelMessages,
            history: effectiveMessages,
            assistant: pendingAssistantResponse,
            contextFingerprint: lastPreparedContextFingerprint,
          });
          const handoff = await continueAgentWorkflowSegmentStep({
            ...(continuationModelProjection
              ? {
                  continuationModelProjection: withoutUndefined(
                    continuationModelProjection,
                  ),
                }
              : {}),
            chatId: options.chatId,
            sessionId: options.sessionId,
            userId: options.userId,
            requestUrl: options.requestUrl,
            authSession: options.authSession,
            currentWorkflowRunId: workflowRunId,
            modelCreditTariff: modelRuntime.modelCreditTariff,
            billedTurnSpendMicros,
            ...(latestUserMessage?.role === "user"
              ? {
                  continuationOriginUserId: latestUserMessage.id,
                  continuationOriginPolicy: originPolicy,
                }
              : {}),
            assistantId,
            pendingAssistantResponse: {
              ...pendingAssistantResponse,
              metadata: {
                ...pendingAssistantResponse.metadata,
                turnDurationMs: Math.max(0, Date.now() - originTurnStartedAt),
              },
            },
            turnStartedAt: Date.now(),
            originTurnStartedAt,
            autoContinueCount: autoContinueCount + 1,
            nextStepOffset: stepOffset + step,
            ...(options.maxSteps !== undefined
              ? { maxSteps: options.maxSteps }
              : {}),
            ...(selectedModelId !== undefined ? { selectedModelId } : {}),
            ...(modelId !== undefined ? { modelId } : {}),
            ...(options.overrideModelId !== undefined
              ? { overrideModelId: options.overrideModelId }
              : {}),
            ...(options.overrideReasoningEffort !== undefined
              ? { overrideReasoningEffort: options.overrideReasoningEffort }
              : {}),
            ...(options.teamRoleModels
              ? { teamRoleModels: options.teamRoleModels }
              : {}),
            ...(options.autoCommitEnabled !== undefined
              ? { autoCommitEnabled: options.autoCommitEnabled }
              : {}),
            ...(options.autoCreatePrEnabled !== undefined
              ? { autoCreatePrEnabled: options.autoCreatePrEnabled }
              : {}),
            ...(options.unattended ? { unattended: true } : {}),
            ...(options.sandboxFreeOnly ? { sandboxFreeOnly: true } : {}),
            ...(options.readOnlyGithub ? { readOnlyGithub: true } : {}),
            ...(options.automationId
              ? { automationId: options.automationId }
              : {}),
            ...(options.automationRunId
              ? { automationRunId: options.automationRunId }
              : {}),
            ...(options.prReviewRunId
              ? { prReviewRunId: options.prReviewRunId }
              : {}),
            ...(managedReviewScope
              ? {
                  managedReviewOriginRunId:
                    managedReviewScope.originWorkflowRunId,
                }
              : {}),
            ...(options.isMentionCustomTask
              ? { isMentionCustomTask: true }
              : {}),
            ...(options.maxTurnSpendCents !== undefined
              ? { maxTurnSpendCents: options.maxTurnSpendCents }
              : {}),
            telemetrySnapshot: telemetry.snapshot({
              modelId: modelId ?? selectedModelId ?? null,
              finishReason: "segment_handoff",
            }),
          });
          if (handoff.ownershipLost || handoff.handoffUnconfirmed) {
            lostStreamOwnership = true;
            workflowStatus = "aborted";
            skipSandboxLifecycle = true;
            await releaseUserBillingTurnStep(
              options.userId,
              workflowRunId,
            ).catch(() => {});
            await sendFinish(writable)
              .then(() => closeStream(writable))
              .catch(() => {});
            streamClosed = true;
            return;
          }
          if (handoff.checkpointUnconfirmed)
            throw new Error(CONTINUATION_CHECKPOINT_UNCONFIRMED);
          if (handoff.continued) {
            continuedToNextSegment = true;
            if (handoff.nextRunId) {
              await sendSegmentHandoffMarker(writable, handoff.nextRunId).catch(
                () => {},
              );
            }
            await sendFinish(writable).catch(() => {});
            await closeStream(writable).catch(() => {});
            break;
          }
        }
        console.warn(
          `[chat-workflow] Turn exceeded maximum duration (${MAX_WORKFLOW_TURN_DURATION_MS}ms) for chat ${options.chatId}`,
        );
        wasTimedOut = true;
        break;
      }
      let result: Awaited<ReturnType<typeof runAgentStep>>;

      const effectiveContextWindow = resolvedContextWindow ?? 200_000;
      const effectiveCompactionThreshold =
        userCompactionThreshold ?? modelMeta?.compactionThreshold;
      const compactionTriggerTokens = Math.floor(
        effectiveContextWindow * effectiveCompactionThreshold,
      );
      const isUnmeasuredPreStepCheck =
        lastKnownInputTokens === undefined &&
        !checkedUnmeasuredCompaction &&
        (Boolean(turnBootstrap.checkpoint) ||
          shouldMeasureHistory(modelMessages, compactionTriggerTokens));
      const shouldCheckPreStepCompaction =
        (lastKnownInputTokens !== undefined &&
          lastKnownInputTokens >= compactionTriggerTokens) ||
        isUnmeasuredPreStepCheck;

      let justCompactedBeforeStep = false;
      if (
        shouldCheckPreStepCompaction &&
        turnBootstrap.checkpoint &&
        estimatedHistoryTokens(modelMessages) >= effectiveContextWindow * 0.8
      ) {
        const bounded = boundToolResultHistory(
          modelMessages,
          effectiveContextWindow,
        );
        if (bounded !== modelMessages) {
          modelMessages.splice(0, modelMessages.length, ...bounded);
          lastKnownInputTokens = undefined;
        }
      }
      if (shouldCheckPreStepCompaction) {
        if (isUnmeasuredPreStepCheck) {
          checkedUnmeasuredCompaction = true;
        }
        const latestUiId = effectiveMessages.at(-1)?.id;
        telemetry.recordStep("compactAndCheckpointStep");
        const compacted: Awaited<
          ReturnType<typeof compactAndCheckpointStep>
        > | null = await compactAndCheckpointStep(
          withoutUndefined({
            messages: withoutUndefined(modelMessages),
            modelId,
            ...(resolvedContextWindow !== undefined
              ? { contextWindowOverride: resolvedContextWindow }
              : {}),
            compactionThresholdOverride: effectiveCompactionThreshold,
            ...(lastKnownInputTokens !== undefined
              ? { lastKnownInputTokens }
              : {}),
            chatId: options.chatId,
            sessionId: options.sessionId,
            userId: options.userId,
            totalUiMessageCount: effectiveMessages.length,
            ...(latestUiId ? { lastUiMessageId: latestUiId } : {}),
          }),
        ).catch((err) => {
          console.warn(
            `[chat-workflow] Pre-step compaction check failed for chat ${options.chatId}:`,
            err,
          );
          return classifyChatError(err) === "durable_step_lost"
            ? {
                messages: modelMessages,
                changed: false,
                didCheckpoint: false,
                publicationUnconfirmed: true as const,
              }
            : null;
        });
        if (compacted?.publicationUnconfirmed) {
          // Stop/supersession takes precedence; an unavailable read never
          // authorizes a new model call. Exact final ownership CAS still
          // protects the current chat if the control read is uncertain.
          wasAborted = await checkChatCancelledStep(
            options.chatId,
            workflowRunId,
          ).catch(() => false);
          explicitStopCause = "compaction_unconfirmed";
          break;
        }
        if (compacted?.changed && compacted.messages.length > 0) {
          justCompactedBeforeStep = true;
          modelMessages.splice(0, modelMessages.length, ...compacted.messages);
          lastKnownInputTokens =
            typeof compacted.postTokens === "number" && compacted.postTokens > 0
              ? compacted.postTokens
              : undefined;
          if (compacted.didCheckpoint) {
            checkedUnmeasuredCompaction = false;
          }
        }
      }

      // A few giant tool results can still exceed the model window even
      // after normal compaction protects its recent tail. On startup with a
      // checkpoint, shrink only tool results and fail visibly rather than
      // sending another predictably oversized model prompt.
      if (turnBootstrap.checkpoint && isUnmeasuredPreStepCheck) {
        const overhead = Math.min(
          15_000,
          Math.floor(effectiveContextWindow * 0.15),
        );
        const maxHistoryTokens = effectiveContextWindow - overhead;
        if (estimatedHistoryTokens(modelMessages) > maxHistoryTokens) {
          const bounded = boundToolResultHistory(
            modelMessages,
            effectiveContextWindow,
          );
          if (bounded !== modelMessages) {
            modelMessages.splice(0, modelMessages.length, ...bounded);
            lastKnownInputTokens = undefined;
          }
          if (estimatedHistoryTokens(modelMessages) > maxHistoryTokens) {
            throw toSafeChatError(
              "Context length exceeded after recovering compacted history. Your messages are preserved; select a model with a larger context window or compact the conversation before retrying.",
            );
          }
        }
      }

      const stepSubagentHistory = pendingAssistantResponse
        ? buildSubagentMessageHistory(
            [pendingAssistantResponse],
            initialSubagentHistoryMap,
          )
        : initialSubagentHistory;
      // Pre-step cancellation, live permission mode, and unread steering inbox
      // injection run inside `runAgentStep` itself so every LLM iteration
      // consumes only 1 Workflow step (3 events) instead of 4 steps (12 events).
      // The last global step (not merely this segment's last step) is
      // reserved for an unattended run's required terminal publication.
      // This does not bypass any credit, cancellation or provider limits.
      const isManagedTerminalBudgetStep = Boolean(
        (options.prReviewRunId || options.automationRunId) &&
        effectiveMaxSteps !== undefined &&
        stepOffset + step + 1 >= effectiveMaxSteps,
      );
      managedTerminalStepAttempted ||= isManagedTerminalBudgetStep;
      const stepAgentOptions: WorkflowAgentOptions = withoutUndefined({
        ...agentOptions,
        ...(isManagedTerminalBudgetStep
          ? {
              managedFinalStep: true,
              toolset: usesReviewSubmission ? ["submit_pr_review"] : [],
            }
          : {}),
        ...(Object.keys(stepSubagentHistory).length > 0
          ? { subagentMessageHistory: stepSubagentHistory }
          : {}),
        ...(lastKnownInputTokens !== undefined ? { lastKnownInputTokens } : {}),
        ...(justCompactedBeforeStep ? { skipCompaction: true } : {}),
        ...(options.agentOptions?.permissionMode
          ? { permissionModeOverride: agentOptions.permissionMode }
          : {}),
      });

      const boundedStepPayload =
        boundStepModelMessagesForSerialization(modelMessages);
      const stepModelMessages: ModelMessage[] = boundedStepPayload.messages;
      // The serialization pass already measured this payload. Compare only
      // consecutive text prompts measured against the same provider usage;
      // no extra full-history stringify or opaque continuation accounting.
      const spendPayloadHasMedia = hasMediaPayload(stepModelMessages);
      const spendGrowthBytes = estimateSerializedPromptGrowth({
        previous: previousSpendPayload,
        currentBytes: boundedStepPayload.serializedBytes,
        modelId,
        measuredInputTokens: lastKnownInputTokens,
        contextChanged:
          justCompactedBeforeStep || Boolean(pendingContinuationCandidate),
        containsMedia: spendPayloadHasMedia,
      });
      if (spendGrowthBytes > 0) {
        stepAgentOptions.spendInputGrowthBytes = spendGrowthBytes;
      }

      // Both fallback and candidate cross the Workflow step boundary.
      // Never turn an optional cache optimization into an oversized payload.
      const candidateBytes = pendingContinuationCandidate
        ? measureUtf8JsonBytes(pendingContinuationCandidate)
        : 0;
      if (
        pendingContinuationCandidate &&
        !justCompactedBeforeStep &&
        boundedStepPayload.serializedBytes + candidateBytes <=
          STEP_PAYLOAD_STRICT_THRESHOLD_BYTES
      ) {
        stepAgentOptions.continuationCandidate = withoutUndefined(
          pendingContinuationCandidate,
        );
      }

      const toolResultsBeforeStep =
        countToolResultsInModelMessages(modelMessages);
      const previousReviewSubmissionParts = usesReviewSubmission
        ? pendingAssistantResponse.parts
        : [];

      try {
        // COMPACT TELEMETRY SCOPE (2026-09-17): the sink wraps the model
        // stream INSIDE runAgentStep ("use step"), not here in the workflow
        // function -- see runAgentStep for why (the Workflow SDK's
        // restricted bundle rejects the module graphs the sink's static
        // imports would pull in from workflow scope).
        //
        // Diagnostic: the SDK reports only `problematicValue undefined`, so
        // log the exact paths on the argument side before it can fail. A
        // hit here identifies the offending property by name.
        reportUndefined("chat.runAgentStep args", [
          stepModelMessages,
          originalMessagesForStep,
          assistantId,
          workflowRunId,
          options.chatId,
          options.sessionId,
          options.userId,
          runtime?.sessionTitle ?? "",
          selectedModelId,
          modelId,
          stepAgentOptions,
          step + 1,
          [],
          remainingBalanceCents,
          modelRuntime.enforceCreditBlock,
          remainingWindowBudgetCents,
        ]);
        const estimatedInputBytes =
          boundedStepPayload.serializedBytes +
          (stepAgentOptions.continuationCandidate ? candidateBytes : 0);
        telemetry.recordStep("runAgentStep", {
          isLlmStep: true,
          inputBytes: estimatedInputBytes,
        });
        // CRITICAL: Never pass `modelCostCatalog` across the Vercel Workflow
        // step-argument serialization boundary! `@workflow/core@5.8.0`'s
        // serializer corrupted floating-point prices inside `modelCostCatalog`
        // when dehydrated alongside large message histories (overwriting
        // `cost.input`/`cost.output` with unrelated floats like `metadata.tps`,
        // causing 1000x+ billing overcharges). `runAgentStep` fetches the live
        // catalog directly inside the `"use step"` function (60s in-process
        // TTL cache in `fetchModelCostCatalog`).
        result = await runAgentStep(
          stepModelMessages,
          originalMessagesForStep,
          assistantId,
          writable,
          workflowRunId,
          options.chatId,
          options.sessionId,
          options.userId,
          runtime?.sessionTitle ?? "",
          selectedModelId,
          modelId,
          stepAgentOptions,
          step + 1,
          [],
          remainingBalanceCents,
          modelRuntime.enforceCreditBlock,
          remainingWindowBudgetCents,
          consecutiveStepRecoveries,
          modelRuntime.modelCreditTariff,
          billedTurnSpendMicros,
        );
      } catch (error) {
        pendingContinuationCandidate = undefined;
        lastPreparedContextFingerprint = undefined;
        if (isStepTimingError(error)) {
          stepTimings.push(error.stepTiming);
          telemetry.recordAgentPhaseTiming(error.stepTiming.phaseTiming);
        }
        // A thrown durable model/tool step may have been interrupted after
        // an external tool ran, or after its result was committed. Only
        // runAgentStep's explicit recoverable result proves replay safety;
        // never automatically rerun a failed or lost durable invocation.
        throw error;
      }

      if (
        pendingContinuationCandidate &&
        "usedContinuationCandidate" in result &&
        result.usedContinuationCandidate
      ) {
        modelMessages.splice(
          0,
          modelMessages.length,
          ...pendingContinuationCandidate.modelMessages,
        );
        stripDanglingToolCalls(modelMessages);
      }
      // Only one opportunity for a handoff projection. On rejection, continue
      // with the reconstructed history and never try it again.
      pendingContinuationCandidate = undefined;
      lastPreparedContextFingerprint =
        "preparedContextFingerprint" in result &&
        typeof result.preparedContextFingerprint === "string"
          ? result.preparedContextFingerprint
          : undefined;
      stepTimings.push(result.stepTiming);
      telemetry.recordAgentPhaseTiming(result.stepTiming.phaseTiming);
      if (
        "injectedSteeringMessage" in result &&
        result.injectedSteeringMessage
      ) {
        modelMessages.push(result.injectedSteeringMessage);
      }
      if (
        "managedPrClosed" in result &&
        result.managedPrClosed &&
        managedReviewScope
      ) {
        let settled: Awaited<ReturnType<typeof settleManagedReviewClosureStep>>;
        try {
          settled = await settleManagedReviewClosureStep(managedReviewScope, {
            costUsd: pendingAssistantResponse.metadata?.totalMessageCost ?? 0,
            durationMs: Math.max(0, Date.now() - originTurnStartedAt),
          });
        } catch (error) {
          lostStreamOwnership = true;
          throw error;
        }
        if (settled === "not_closed") {
          if (++managedClosureRechecks > 3)
            throw new Error("PR closure kept changing during cancellation");
          // No model call occurred; reopen won the race, so retry preflight.
          step--;
          continue;
        }
        if (settled === "ownership_conflict") {
          lostStreamOwnership = true;
          workflowStatus = "aborted";
          skipSandboxLifecycle = true;
          await clearActiveStream(options.chatId, workflowRunId).catch(
            () => {},
          );
          await releaseUserBillingTurnStep(options.userId, workflowRunId).catch(
            () => {},
          );
          await sendFinish(writable)
            .then(() => closeStream(writable))
            .catch(() => {});
          streamClosed = true;
          return;
        }
        managedClosureSettledOriginRunId =
          managedReviewScope.originWorkflowRunId;
        // Atomic settlement already cleared the slot; do not persist stale
        // sandbox state, refresh or re-kick archived workspace.
        skipSandboxLifecycle = true;
        sandboxState = undefined;
      }
      if (
        !skipSandboxLifecycle &&
        "resolvedToolSandboxState" in result &&
        result.resolvedToolSandboxState
      ) {
        sandboxState = result.resolvedToolSandboxState;
      }
      if (!("recoverableStepError" in result && result.recoverableStepError)) {
        pendingAssistantResponse =
          result.responseMessage ?? pendingAssistantResponse;
        shouldRefreshCachedDiff =
          shouldRefreshCachedDiff ||
          shouldRefreshDiffCacheForParts(pendingAssistantResponse.parts);
        originalMessagesForStep = [pendingAssistantResponse];
        modelMessages.push(...result.responseMessages);

        const completedMutationCount = pendingAssistantResponse.parts.filter(
          (part) =>
            isToolUIPart(part) &&
            DIFF_REFRESHING_TOOL_TYPES.has(part.type) &&
            (part.state === "output-available" ||
              part.state === "output-error"),
        ).length;
        if (
          sandboxState &&
          completedMutationCount > lastWorkspaceBackupToolCount &&
          Date.now() - lastWorkspaceBackupAtMs >= MID_TURN_BACKUP_INTERVAL_MS
        ) {
          lastWorkspaceBackupAtMs = Date.now();
          const saved = await backupSessionWorkspaceStep(
            options.sessionId,
            sandboxState,
          ).catch((err) => {
            console.warn(
              "[workflow] Best-effort mid-turn workspace backup failed:",
              err,
            );
            return false;
          });
          if (saved) lastWorkspaceBackupToolCount = completedMutationCount;
        }
      }

      if (result.failedDebits && result.failedDebits.length > 0) {
        telemetry.recordStep("flushStepDebitsStep");
        try {
          await flushStepDebitsStep(options.userId, result.failedDebits);
        } catch {
          console.error(
            `[chat-workflow] Settlement unconfirmed in batch of ${result.failedDebits.length} deferred debit(s) in chat ${options.chatId}`,
          );
          // The durable runAgentStep result retains failedDebits with the
          // original reference, model, amount and quote. Never discard
          // the known prior usage or authorize another paid effect on
          // the assumption this failed settlement was a successful debit.
          explicitStopCause = "settlement_unconfirmed";
        }
      }

      wasAborted = wasAborted || result.stepWasAborted;
      if (explicitStopCause === "settlement_unconfirmed" && !wasAborted) {
        // Stop or a successor may have arrived while the debit flush was
        // draining. Recheck control before choosing a primary terminal
        // outcome. An unknown read never authorizes paid work: the
        // settlement stop stands and the final owner-CAS guards writes.
        wasAborted = await checkChatCancelledStep(
          options.chatId,
          workflowRunId,
        ).catch(() => false);
      }
      finalFinishReason = result.finishReason;
      remainingBalanceCents = result.remainingBalanceCents;
      remainingWindowBudgetCents = result.remainingWindowBudgetCents;
      billedTurnSpendMicros = result.billedTurnSpendMicros;
      creditExhausted = creditExhausted || result.creditExhausted;
      windowExhausted = windowExhausted || result.windowExhausted;
      turnSpendCapped = turnSpendCapped || result.turnSpendCapped;

      // Store the input size belonging to the successful measured request,
      // not its newly appended response. Steering was read inside the step.
      const measuredInput = result.stepUsage?.inputTokens;
      previousSpendPayload =
        typeof measuredInput === "number" &&
        measuredInput > 0 &&
        !spendPayloadHasMedia &&
        !(
          "usedContinuationCandidate" in result &&
          result.usedContinuationCandidate
        ) &&
        !("recoverableStepError" in result && result.recoverableStepError)
          ? {
              bytes:
                boundedStepPayload.serializedBytes +
                ("injectedSteeringMessage" in result &&
                result.injectedSteeringMessage
                  ? measureUtf8JsonBytes(result.injectedSteeringMessage) + 1
                  : 0),
              modelId,
              inputTokens: measuredInput,
            }
          : undefined;

      if (result.stepUsage) {
        totalUsage = totalUsage
          ? addLanguageModelUsage(totalUsage, result.stepUsage)
          : result.stepUsage;
        if (
          typeof result.stepUsage.inputTokens === "number" &&
          result.stepUsage.inputTokens > 0
        ) {
          lastKnownInputTokens = result.stepUsage.inputTokens;
        }
      }

      const workspaceRecoveryNotice =
        "workspaceRecoveryBlocked" in result
          ? result.workspaceRecoveryBlocked
          : undefined;
      const workspaceCapacityNotice =
        "workspaceCapacityBlocked" in result
          ? result.workspaceCapacityBlocked
          : undefined;
      const workspaceStopNotice =
        workspaceRecoveryNotice || workspaceCapacityNotice;
      if (
        workspaceStopNotice &&
        explicitStopCause !== "settlement_unconfirmed" &&
        !wasAborted &&
        !creditExhausted &&
        !windowExhausted &&
        !turnSpendCapped
      ) {
        explicitStopCause = workspaceRecoveryNotice
          ? "workspace_recovery_blocked"
          : "sandbox_capacity_blocked";
        const code = workspaceRecoveryNotice
          ? "WORKSPACE_RECOVERY_REQUIRED"
          : "SANDBOX_CAPACITY_UNAVAILABLE";
        const notice = workspaceStopNotice;
        const hasPriorParts = pendingAssistantResponse.parts.length > 0;
        const setupReceipt = hasPriorParts
          ? null
          : createSyntheticTerminalTextReceipt(
              workflowRunId,
              "workspace-blocked",
              notice,
            );
        pendingAssistantResponse = {
          ...pendingAssistantResponse,
          parts: setupReceipt
            ? [syntheticTerminalTextPart(setupReceipt)]
            : pendingAssistantResponse.parts,
          metadata: {
            ...pendingAssistantResponse.metadata,
            syntheticTerminalText: setupReceipt,
            turnErrorCode: code,
            ...(hasPriorParts ? { turnError: notice } : {}),
          },
        };
        await sendSetupBlockedNotice(
          writable,
          notice,
          code,
          hasPriorParts,
          setupReceipt,
        );
        await persistAssistantMessage(
          options.chatId,
          pendingAssistantResponse,
          workflowRunId,
        );
        break;
      }

      if ("recoverableStepError" in result && result.recoverableStepError) {
        const previousMetadata = pendingAssistantResponse.metadata;
        const attemptMetadata = result.responseMessage?.metadata;
        // Preserve only reported usage/cost, not a reasoning-only failed
        // response's contents or a fictitious provider charge. The next
        // attempt must see the real cumulative cap and remaining plan budget.
        const accumulatedCost =
          attemptMetadata?.totalMessageCost ??
          (result.stepCost !== undefined
            ? (previousMetadata?.totalMessageCost ?? 0) + result.stepCost
            : previousMetadata?.totalMessageCost);
        const accumulatedUsage =
          attemptMetadata?.totalMessageUsage ??
          (result.stepUsage
            ? previousMetadata?.totalMessageUsage
              ? addLanguageModelUsage(
                  previousMetadata.totalMessageUsage,
                  result.stepUsage,
                )
              : result.stepUsage
            : previousMetadata?.totalMessageUsage);
        pendingAssistantResponse = {
          ...pendingAssistantResponse,
          metadata: {
            ...previousMetadata,
            ...(accumulatedCost !== undefined
              ? { totalMessageCost: accumulatedCost }
              : {}),
            ...(accumulatedUsage
              ? { totalMessageUsage: accumulatedUsage }
              : {}),
            ...(creditExhausted ? { creditExhausted: true } : {}),
            ...(windowExhausted ? { windowExhausted: true } : {}),
            ...(turnSpendCapped ? { turnSpendCapped: true } : {}),
          },
        };
        const previousOriginal = originalMessagesForStep.at(-1);
        originalMessagesForStep =
          previousOriginal?.role === "assistant" &&
          previousOriginal.id === pendingAssistantResponse.id
            ? [
                ...originalMessagesForStep.slice(0, -1),
                pendingAssistantResponse,
              ]
            : [...originalMessagesForStep, pendingAssistantResponse];
        if (
          creditExhausted ||
          windowExhausted ||
          turnSpendCapped ||
          wasAborted ||
          explicitStopCause === "settlement_unconfirmed"
        ) {
          finalFinishReason = "stop";
          break;
        }
        if (
          pendingAssistantResponse &&
          pendingAssistantResponse.parts.length > 0 &&
          !("checkpointPersisted" in result && result.checkpointPersisted)
        ) {
          await persistAssistantMessage(
            options.chatId,
            pendingAssistantResponse,
            workflowRunId,
          );
        }
        const errorCategory = classifyChatError(result.recoverableStepError);
        const upcomingRecoveryCost =
          "recoveryAction" in result && result.recoveryAction === "compact"
            ? WORKFLOW_COMPACTION_RETRY_DELIVERIES
            : WORKFLOW_RETRY_DELIVERIES_PER_RECOVERY;
        if (
          canScheduleRetryRecovery({
            consecutiveRecoveries: consecutiveStepRecoveries,
            retryDeliveriesUsed,
            upcomingRecoveryDeliveries: upcomingRecoveryCost,
            errorCategory,
            noOutputRetriesUsed,
          })
        ) {
          if (await checkChatCancelledStep(options.chatId, workflowRunId)) {
            wasAborted = true;
            break;
          }
          const recoveryAction =
            "recoveryAction" in result ? result.recoveryAction : undefined;
          if (
            errorCategory === "no_output" &&
            noOutputRetriesUsed === 0 &&
            (turnBootstrap.checkpoint ||
              shouldMeasureHistory(modelMessages, effectiveContextWindow))
          ) {
            const bounded = boundToolResultHistory(
              modelMessages,
              effectiveContextWindow,
            );
            if (bounded !== modelMessages) {
              modelMessages.splice(0, modelMessages.length, ...bounded);
              lastKnownInputTokens = undefined;
            }
          }
          if (recoveryAction === "compact") {
            const latestUiId = effectiveMessages.at(-1)?.id;
            telemetry.recordStep("compactAndCheckpointStep");
            const compacted: Awaited<
              ReturnType<typeof compactAndCheckpointStep>
            > | null = await compactAndCheckpointStep(
              withoutUndefined({
                messages: withoutUndefined(modelMessages),
                modelId,
                ...(modelMeta?.contextWindow !== undefined
                  ? { contextWindowOverride: modelMeta.contextWindow }
                  : {}),
                compactionThresholdOverride: 0.35,
                chatId: options.chatId,
                sessionId: options.sessionId,
                userId: options.userId,
                totalUiMessageCount: effectiveMessages.length,
                ...(latestUiId ? { lastUiMessageId: latestUiId } : {}),
              }),
            ).catch((err) =>
              classifyChatError(err) === "durable_step_lost"
                ? {
                    messages: modelMessages,
                    changed: false,
                    didCheckpoint: false,
                    publicationUnconfirmed: true as const,
                  }
                : null,
            );
            if (compacted?.publicationUnconfirmed) {
              wasAborted = await checkChatCancelledStep(
                options.chatId,
                workflowRunId,
              ).catch(() => false);
              explicitStopCause = "compaction_unconfirmed";
              break;
            }
            if (compacted?.changed && compacted.messages.length > 0) {
              modelMessages.splice(
                0,
                modelMessages.length,
                ...compacted.messages,
              );
              lastKnownInputTokens = undefined;
            } else if (modelMessages.length > 4) {
              const splitIdx = Math.max(1, modelMessages.length - 4);
              const recovered = buildEmergencyCompactionHistory(
                modelMessages,
                splitIdx,
              );
              modelMessages.splice(0, modelMessages.length, ...recovered);
              stripDanglingToolCalls(modelMessages);
              lastKnownInputTokens = undefined;
            }
          } else {
            stripDanglingToolCalls(modelMessages);
          }
          const backoffSeconds =
            WORKFLOW_STEP_RECOVERY_BACKOFF_SECONDS[
              Math.min(
                consecutiveStepRecoveries,
                WORKFLOW_STEP_RECOVERY_BACKOFF_SECONDS.length - 1,
              )
            ] ?? 5;
          consecutiveStepRecoveries++;
          if (errorCategory === "no_output") noOutputRetriesUsed++;
          retryDeliveriesUsed += upcomingRecoveryCost;
          telemetry.recordRetryRecovery();
          console.warn(
            `[chat-workflow] Mid-stream recoverable error${recoveryAction ? ` (${recoveryAction})` : ""} on step ${step + 1} for chat ${options.chatId}; sleeping ${backoffSeconds}s before retry (${consecutiveStepRecoveries}/${MAX_CONSECUTIVE_STEP_RECOVERIES})`,
          );
          if (!chatMarkedSleeping) {
            chatMarkedSleeping = true;
            await setChatRunStatusStep(
              options.chatId,
              "sleeping",
              workflowRunId,
            ).catch(() => {});
          }
          await sleep(`${backoffSeconds}s`);
          if (await checkChatCancelledStep(options.chatId, workflowRunId)) {
            wasAborted = true;
            break;
          }
          if (chatMarkedSleeping) {
            chatMarkedSleeping = false;
            await setChatRunStatusStep(
              options.chatId,
              "running",
              workflowRunId,
            ).catch(() => {});
          }
          step--;
          continue;
        }
        throw new Error(result.recoverableStepError);
      }

      consecutiveStepRecoveries = 0;

      // Durable mid-turn checkpoint.
      //
      // In the common path, `runAgentStep` already persisted this step's
      // finalized `responseMessage` via `persistAssistantMessageInternal` before
      // returning (`checkpointPersisted: true`), avoiding an extra Workflow
      // step (3 events) + full message JSON serialization on every LLM step.
      // This fallback only runs if a step returned without checkpointing.
      if (
        pendingAssistantResponse &&
        !("checkpointPersisted" in result && result.checkpointPersisted)
      ) {
        await persistAssistantMessage(
          options.chatId,
          pendingAssistantResponse,
          workflowRunId,
        );
      }

      // The preceding checkpoint is retained. Stop before recovery,
      // compaction, continuation or another model/tool invocation.
      if (explicitStopCause === "settlement_unconfirmed") break;

      // Keep the prompt prefix strictly append-only between real compactions.
      // Mutating earlier tool results mid-turn invalidates DeepSeek/OpenAI/Anthropic
      // KV prefix caches (turning a $0.002 cached step into a $0.10+ uncached step)
      // and causes context occupancy to jump backwards without compaction.
      const prunedLoopMessages = withoutUndefined(
        pruneReasoningBeforeLastMessage(modelMessages),
      );
      if (
        prunedLoopMessages.length !== modelMessages.length ||
        prunedLoopMessages.some(
          (message, index) => message !== modelMessages[index],
        )
      ) {
        modelMessages.splice(0, modelMessages.length, ...prunedLoopMessages);
      }

      // See stripDanglingToolCalls's own comment above -- guards against
      // AI_MissingToolResultsError poisoning every subsequent step of
      // this same turn.
      stripDanglingToolCalls(modelMessages);
      if (creditExhausted || windowExhausted || turnSpendCapped) {
        // Real-time billing (see runAgentStep) already aborted the
        // in-flight model call -- the running balance hit zero, an
        // Entry-plan usage window filled, or this turn alone crossed
        // MAX_TURN_SPEND_CENTS. Either way, stop the outer step loop
        // too instead of starting another step.
        break;
      }

      if (
        "requiredUsageUnverified" in result &&
        result.requiredUsageUnverified &&
        !wasAborted &&
        !result.stepWasAborted
      ) {
        explicitStopCause = "usage_unverified";
        break;
      }

      if (wasAborted || result.stepWasAborted) {
        console.warn(
          `[chat-workflow] Step was aborted for chat ${options.chatId}. Stopping workflow execution immediately.`,
        );
        wasAborted = true;
        break;
      }

      if (
        !(
          "postStepCancellationChecked" in result &&
          result.postStepCancellationChecked
        ) &&
        (await checkChatCancelledStep(options.chatId, workflowRunId))
      ) {
        console.warn(
          `[chat-workflow] Chat ${options.chatId} was marked cancelled or superseded after step. Stopping loop.`,
        );
        wasAborted = true;
        break;
      }

      if (usesReviewSubmission) {
        const submission = evaluatePrReviewSubmission({
          parts: result.responseMessage?.parts ?? [],
          previousParts: previousReviewSubmissionParts,
          responseMessages: result.responseMessages,
          attestations:
            "reviewSubmissionAttestations" in result
              ? result.reviewSubmissionAttestations
              : [],
          attestationUnsafe:
            "reviewSubmissionAttestationUnsafe" in result &&
            result.reviewSubmissionAttestationUnsafe === true,
          finishReason: result.finishReason,
        });
        if (submission.status !== "none") {
          const pendingInteraction =
            submission.status === "accepted" &&
            shouldPauseForToolInteraction(pendingAssistantResponse.parts);
          const unsettledTools =
            submission.status === "accepted" &&
            !pendingInteraction &&
            hasUnsettledToolParts(pendingAssistantResponse.parts);
          if (
            submission.status === "accepted" &&
            !pendingInteraction &&
            !unsettledTools
          ) {
            verifiedReviewSubmissionText = submission.text;
          } else {
            invalidReviewSubmission = true;
            explicitStopCause = "invalid_review_submission";
            const before =
              "reviewSubmissionPreflight" in result
                ? result.reviewSubmissionPreflight
                : undefined;
            reviewSubmissionDiagnostic = {
              beforeBoundary: readReviewSubmissionDiagnosticCode(before),
              afterBoundary:
                submission.status === "invalid"
                  ? submission.reason
                  : pendingInteraction
                    ? "pending_interaction"
                    : "unsettled_tool",
              metadataReconstructed:
                "reviewSubmissionMetadataReconstructed" in result &&
                typeof result.reviewSubmissionMetadataReconstructed ===
                  "boolean"
                  ? result.reviewSubmissionMetadataReconstructed
                  : null,
            };
          }
          // A terminal handoff is not another agent iteration. Stop before
          // the ordinary tool continuation/step-budget checks.
          break;
        }
      }

      const shouldContinue =
        result.finishReason === "tool-calls" &&
        !shouldPauseForToolInteraction(
          result.responseMessage?.parts ?? pendingAssistantResponse.parts,
        );

      if (!shouldContinue) {
        const producedFinalText = result.responseMessages.some(
          (msg) =>
            msg.role === "assistant" &&
            (typeof msg.content === "string"
              ? msg.content.trim().length > 0
              : Array.isArray(msg.content) &&
                msg.content.some(
                  (part) =>
                    part &&
                    typeof part === "object" &&
                    part.type === "text" &&
                    typeof part.text === "string" &&
                    part.text.trim().length > 0,
                )),
        );
        if (
          justCompactedBeforeStep &&
          !producedFinalText &&
          !shouldPauseForToolInteraction(
            result.responseMessage?.parts ?? pendingAssistantResponse.parts,
          )
        ) {
          // A compaction nudge consumes the next iteration. At the final
          // global step there is no next iteration, so report exhaustion.
          if (
            effectiveMaxSteps !== undefined &&
            stepOffset + step + 1 >= effectiveMaxSteps
          ) {
            exhaustedMaxSteps = true;
            break;
          }
          modelMessages.push({
            role: "user",
            content:
              "[System notice: Context compaction just completed. Continue the task in progress and provide your full response without stopping early.]",
          });
          continue;
        }
        break;
      }

      if (
        effectiveMaxSteps !== undefined &&
        stepOffset + step + 1 >= effectiveMaxSteps
      ) {
        exhaustedMaxSteps = true;
        break;
      }

      // Zero-progress guard: if finishReason === "tool-calls" yet zero surviving
      // tool-result messages were appended to modelMessages (e.g. a stream/metadata
      // fault dropped tool history or stripDanglingToolCalls removed orphaned calls),
      // continuing would replay the exact same prompt with amnesia and bypass
      // signature-based loop guards.
      const toolResultsAfterStep =
        countToolResultsInModelMessages(modelMessages);
      if (toolResultsAfterStep <= toolResultsBeforeStep) {
        consecutiveZeroProgressToolSteps += 1;
        if (
          consecutiveZeroProgressToolSteps >=
          MAX_CONSECUTIVE_ZERO_PROGRESS_TOOL_STEPS
        ) {
          console.warn(
            `[chat-workflow] Detected ${consecutiveZeroProgressToolSteps} consecutive tool-calls steps with zero persisted tool results for chat ${options.chatId}. Breaking loop to prevent amnesia repetition.`,
          );
          explicitStopCause = "zero_progress";
          break;
        }
      } else {
        consecutiveZeroProgressToolSteps = 0;
      }

      // Loop breaker (cost & token optimization): detect consecutive identical tool
      // calls across steps (e.g. model calling identical failing commands repeatedly
      // without changing args). Short-circuits runaway loops to preserve model tokens.
      const stepToolCallSignatures: string[] = [];
      const stepToolCallRecords: Array<{
        toolName: string;
        signature: string;
      }> = [];
      for (const msg of result.responseMessages) {
        if (msg.role === "assistant" && Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (
              part &&
              typeof part === "object" &&
              (part as { type?: string }).type === "tool-call"
            ) {
              const tc = part as {
                toolName?: string;
                input?: unknown;
                args?: unknown;
              };
              const name = tc.toolName ?? "unknown";
              const sig = normalizeToolCallSignature(
                name,
                tc.input ?? tc.args ?? {},
              );
              stepToolCallSignatures.push(sig);
              stepToolCallRecords.push({ toolName: name, signature: sig });
            }
          }
        }
      }

      const guardDecision = loopGuard.recordStep(stepToolCallRecords);
      if (guardDecision.action === "warn") {
        console.warn(
          `[chat-workflow] Loop guard warning for chat ${options.chatId}: ${guardDecision.reason}`,
        );
        modelMessages.push({
          role: "user",
          content:
            "[System notice: You have repeated exploration tool calls without making progress. Stop exploring and either complete the task directly with the context you already have, or ask the user one concise clarifying question.]",
        });
      } else if (guardDecision.action === "break") {
        console.warn(
          `[chat-workflow] Loop guard breaking runaway turn for chat ${options.chatId}: ${guardDecision.reason}`,
        );
        explicitStopCause = "loop_guard";
        break;
      }

      if (stepToolCallSignatures.length > 0) {
        const currentSignature = stepToolCallSignatures.join(";");
        if (currentSignature === lastConsecutiveToolSignature) {
          consecutiveIdenticalToolCount++;
          if (
            consecutiveIdenticalToolCount >=
            MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS
          ) {
            console.warn(
              `[chat-workflow] Consecutive identical tool call loop detected (${consecutiveIdenticalToolCount}x) for chat ${options.chatId}. Breaking loop to prevent runaway token spend.`,
            );
            explicitStopCause = "identical_tool_loop";
            break;
          }
        } else {
          lastConsecutiveToolSignature = currentSignature;
          consecutiveIdenticalToolCount = 1;
        }
      }

      const hitSegmentStepCap = step + 1 >= segmentMaxSteps;
      const hitSegmentByteBudget =
        telemetry.getTotalSerializedBytes() >= MAX_SEGMENT_SERIALIZED_BYTES;
      const hitSegmentDurationCap =
        Date.now() - segmentStartedAt >= segmentMaxDurationMs;
      const hasRemainingTurnTime =
        Date.now() - turnStartedAt < MAX_WORKFLOW_TURN_DURATION_MS;
      const canAutoContinueAfterWindow =
        !hasRemainingTurnTime && autoContinueCount < MAX_AUTO_CONTINUATIONS;

      if (
        (hitSegmentStepCap || hitSegmentByteBudget || hitSegmentDurationCap) &&
        (hasRemainingTurnTime || canAutoContinueAfterWindow)
      ) {
        telemetry.recordStep("continueAgentWorkflowSegmentStep");
        const continuationModelProjection = makeContinuationModelProjection({
          modelMessages,
          history: effectiveMessages,
          assistant: pendingAssistantResponse,
          contextFingerprint: lastPreparedContextFingerprint,
        });
        const handoff = await continueAgentWorkflowSegmentStep({
          ...(continuationModelProjection
            ? {
                continuationModelProjection: withoutUndefined(
                  continuationModelProjection,
                ),
              }
            : {}),
          chatId: options.chatId,
          sessionId: options.sessionId,
          userId: options.userId,
          requestUrl: options.requestUrl,
          authSession: options.authSession,
          currentWorkflowRunId: workflowRunId,
          modelCreditTariff: modelRuntime.modelCreditTariff,
          billedTurnSpendMicros,
          ...(latestUserMessage?.role === "user"
            ? {
                continuationOriginUserId: latestUserMessage.id,
                continuationOriginPolicy: originPolicy,
              }
            : {}),
          assistantId,
          pendingAssistantResponse: {
            ...pendingAssistantResponse,
            metadata: {
              ...pendingAssistantResponse.metadata,
              turnDurationMs: Math.max(0, Date.now() - originTurnStartedAt),
            },
          },
          turnStartedAt: canAutoContinueAfterWindow
            ? Date.now()
            : turnStartedAt,
          originTurnStartedAt,
          autoContinueCount: canAutoContinueAfterWindow
            ? autoContinueCount + 1
            : autoContinueCount,
          nextStepOffset: stepOffset + step + 1,
          ...(options.maxSteps !== undefined
            ? { maxSteps: options.maxSteps }
            : {}),
          ...(selectedModelId !== undefined ? { selectedModelId } : {}),
          ...(modelId !== undefined ? { modelId } : {}),
          ...(options.overrideModelId !== undefined
            ? { overrideModelId: options.overrideModelId }
            : {}),
          ...(options.overrideReasoningEffort !== undefined
            ? { overrideReasoningEffort: options.overrideReasoningEffort }
            : {}),
          ...(options.teamRoleModels
            ? { teamRoleModels: options.teamRoleModels }
            : {}),
          ...(options.autoCommitEnabled !== undefined
            ? { autoCommitEnabled: options.autoCommitEnabled }
            : {}),
          ...(options.autoCreatePrEnabled !== undefined
            ? { autoCreatePrEnabled: options.autoCreatePrEnabled }
            : {}),
          ...(options.unattended ? { unattended: true } : {}),
          ...(options.sandboxFreeOnly ? { sandboxFreeOnly: true } : {}),
          ...(options.readOnlyGithub ? { readOnlyGithub: true } : {}),
          ...(options.automationId
            ? { automationId: options.automationId }
            : {}),
          ...(options.automationRunId
            ? { automationRunId: options.automationRunId }
            : {}),
          ...(options.prReviewRunId
            ? { prReviewRunId: options.prReviewRunId }
            : {}),
          ...(managedReviewScope
            ? {
                managedReviewOriginRunId:
                  managedReviewScope.originWorkflowRunId,
              }
            : {}),
          ...(options.isMentionCustomTask ? { isMentionCustomTask: true } : {}),
          ...(options.maxTurnSpendCents !== undefined
            ? { maxTurnSpendCents: options.maxTurnSpendCents }
            : {}),
          telemetrySnapshot: telemetry.snapshot({
            modelId: modelId ?? selectedModelId ?? null,
            finishReason: "segment_handoff",
          }),
        });
        if (handoff.ownershipLost || handoff.handoffUnconfirmed) {
          lostStreamOwnership = true;
          workflowStatus = "aborted";
          skipSandboxLifecycle = true;
          await releaseUserBillingTurnStep(options.userId, workflowRunId).catch(
            () => {},
          );
          await sendFinish(writable)
            .then(() => closeStream(writable))
            .catch(() => {});
          streamClosed = true;
          return;
        }
        if (handoff.checkpointUnconfirmed)
          throw new Error(CONTINUATION_CHECKPOINT_UNCONFIRMED);
        if (handoff.continued) {
          continuedToNextSegment = true;
          if (handoff.nextRunId) {
            await sendSegmentHandoffMarker(writable, handoff.nextRunId).catch(
              () => {},
            );
          }
          await sendFinish(writable).catch(() => {});
          await closeStream(writable).catch(() => {});
          streamClosed = true;
          break;
        }
      }
    }

    if (continuedToNextSegment) {
      return;
    }

    if (sandboxState) {
      await refreshLifecycleActivity(options.sessionId);
    }

    if (totalUsage) {
      pendingAssistantResponse = {
        ...pendingAssistantResponse,
        metadata: {
          ...pendingAssistantResponse.metadata,
          totalMessageUsage: totalUsage,
        },
      };
    }

    if (creditExhausted) {
      // Surfaced so the client can render a dedicated "you're out of
      // credit" notice (see session-chat-content.tsx) distinct from the
      // generic "The request was stopped." abort text -- real-time
      // billing in runAgentStep already stopped generation the instant
      // the balance hit zero.
      pendingAssistantResponse = {
        ...pendingAssistantResponse,
        metadata: {
          ...pendingAssistantResponse.metadata,
          creditExhausted: true,
        },
      };
    }

    if (windowExhausted) {
      // Distinct from creditExhausted: an Entry-plan usage window
      // filled mid-turn. The account may still have balance, so
      // telling the user to top up would be wrong -- the client
      // explains that the window refills continuously instead.
      pendingAssistantResponse = {
        ...pendingAssistantResponse,
        metadata: {
          ...pendingAssistantResponse.metadata,
          windowExhausted: true,
        },
      };
    }

    if (turnSpendCapped) {
      // Distinct from creditExhausted: the account still has balance,
      // but this one turn alone crossed MAX_TURN_SPEND_CENTS (runaway
      // multi-tool-call loop protection). Surfaced so the client can
      // tell the user why generation stopped instead of just going
      // silent mid-answer.
      pendingAssistantResponse = {
        ...pendingAssistantResponse,
        metadata: {
          ...pendingAssistantResponse.metadata,
          turnSpendCapped: true,
        },
      };
    }

    if (wasTimedOut) {
      // Client renders the themed stop-notice card from turnTimedOut
      // metadata — same design as the $5-cap / window / credit notices.
      const lastPart = pendingAssistantResponse.parts.at(-1);
      if (lastPart?.type === "text") {
        pendingAssistantResponse = {
          ...pendingAssistantResponse,
          metadata: {
            ...pendingAssistantResponse.metadata,
            turnTimedOut: true,
          },
        };
      } else {
        pendingAssistantResponse = {
          ...pendingAssistantResponse,
          metadata: {
            ...pendingAssistantResponse.metadata,
            turnTimedOut: true,
          },
        };
      }
    }

    pendingAssistantResponse = {
      ...pendingAssistantResponse,
      metadata: {
        ...pendingAssistantResponse.metadata,
        turnDurationMs: Math.max(0, Date.now() - originTurnStartedAt),
      },
    };

    if (sandboxState) {
      // No provider reconnection here: the provisioner/tool gate owns state.
      // If ownership/identity changed, suppress stale finalization operations.
      sandboxState =
        (await persistSandboxState(options.sessionId, sandboxState)) ??
        undefined;
    }

    if (wasAborted) {
      // Stop remains the primary terminal authority even if settlement failed
      // concurrently. The durable step result and bounded failed-flush log
      // carry the secondary evidence; no separate cancelled-state mutation.
      if (
        !managedClosureSettledOriginRunId &&
        pendingAssistantResponse.parts.length > 0
      ) {
        await persistAssistantMessage(
          options.chatId,
          pendingAssistantResponse,
          workflowRunId,
        );
      }

      await Promise.all([
        ...(managedClosureSettledOriginRunId
          ? []
          : [
              finalizeAbortedChatStep(options.chatId, workflowRunId).catch(
                (err) => {
                  console.warn(
                    "[workflow] Best-effort finalizeAbortedChatStep failed after abort:",
                    err,
                  );
                },
              ),
            ]),
        releaseUserBillingTurnStep(options.userId, workflowRunId).catch(
          (err) => {
            console.warn(
              "[workflow] Best-effort releaseUserBillingTurnStep failed after abort:",
              err,
            );
          },
        ),
        ...(sandboxState && shouldRefreshCachedDiff
          ? [
              refreshDiffCache(options.sessionId, sandboxState).catch((err) => {
                console.warn(
                  "[workflow] Best-effort refreshDiffCache failed after abort:",
                  err,
                );
              }),
            ]
          : []),
      ]);

      await sendFinish(writable)
        .then(() => closeStream(writable))
        .catch((err) => {
          console.warn(
            "[workflow] Best-effort sendFinish/closeStream failed after abort:",
            err,
          );
        });
      streamClosed = true;
      didPersistFinalCompletion = true;
      workflowStatus = "aborted";
      return;
    }

    const turnCompletionInput = {
      finalFinishReason,
      explicitCause: explicitStopCause,
      wasAborted,
      wasTimedOut,
      creditExhausted,
      windowExhausted,
      turnSpendCapped,
      exhaustedMaxSteps,
      hasPendingInteraction: shouldPauseForToolInteraction(
        pendingAssistantResponse.parts,
      ),
      hasUnsettledToolExecution: hasUnsettledToolParts(
        pendingAssistantResponse.parts,
      ),
    };
    const executionVerificationNotice =
      explicitStopCause === "compaction_unconfirmed"
        ? compactionUnconfirmedNotice
        : explicitStopCause === "settlement_unconfirmed"
          ? settlementUnconfirmedNotice
          : explicitStopCause === "usage_unverified"
            ? "The model’s complete usage cost could not be verified. Saved progress is available; any recorded cost is a lower bound."
            : undefined;
    const isManagedAutomatedRun = Boolean(
      options.automationRunId || options.prReviewRunId,
    );
    completionOutcome = classifyTurnCompletion({
      ...turnCompletionInput,
      terminalText: usesReviewSubmission
        ? (verifiedReviewSubmissionText ?? "")
        : extractReviewFinalText(pendingAssistantResponse.parts),
      verifiedReviewSubmission: verifiedReviewSubmissionText !== null,
    });
    if (
      isManagedAutomatedRun &&
      !invalidReviewSubmission &&
      !exhaustedMaxSteps
    ) {
      const candidate = selectManagedTerminalText({
        completionOutcome,
        reply: pendingAssistantResponse,
        usesReviewSubmission,
        verifiedReviewSubmissionText,
      });
      const automationOutcome =
        options.automationRunId && candidate.trim()
          ? classifyAutomationOutcome("completed", candidate)
          : undefined;
      const validMention =
        !options.isMentionCustomTask || extractMentionReply(candidate) !== null;
      const validAutomation =
        !options.automationRunId || Boolean(automationOutcome?.summary);
      if (!candidate.trim() || !validMention || !validAutomation) {
        // The managed finalizer refuses missing or malformed local output.
        // Persist that same truth, independently of later GitHub delivery.
        managedMissingTerminalNotice = managedTerminalStepAttempted
          ? "The run reached its execution step budget without a valid terminal result. Open the run chat for details."
          : "The run ended without a verified terminal result. Open the run chat for details.";
      } else if (automationOutcome?.status === "failed") {
        // Partial/Blocked are valid, reported failures, not missing output.
        // Preserve the exact safe terminal body for the finalizer to classify
        // again; the workflow/telemetry notice contains no model text.
        automationReportedFailureText = candidate;
        managedMissingTerminalNotice =
          "The automation reported a partial or blocked outcome. Open the run chat for details.";
      }
      if (managedMissingTerminalNotice && completionOutcome === "succeeded") {
        completionOutcome = "incomplete";
      }
    }
    knownTerminalFailureNotice = invalidReviewSubmission
      ? invalidReviewSubmissionNotice
      : exhaustedMaxSteps
        ? stepBudgetNotice
        : (executionVerificationNotice ?? managedMissingTerminalNotice);
    terminalStopCause = resolveWorkflowStopCause({
      ...turnCompletionInput,
      hasPendingApproval: pendingAssistantResponse.parts.some(
        (part) => isToolUIPart(part) && part.state === "approval-requested",
      ),
      completionOutcome,
      verifiedReviewSubmission: verifiedReviewSubmissionText !== null,
    });
    // The explicit budget stop is incomplete, not a successful turn.
    // Keep all saved progress/usage and provide a visible notice even when
    // the model produced only tools or reasoning.
    const budgetNoticeNeedsText =
      exhaustedMaxSteps &&
      !extractPlainText(pendingAssistantResponse.parts).trim();
    const budgetReceipt = budgetNoticeNeedsText
      ? createSyntheticTerminalTextReceipt(
          workflowRunId,
          "step-budget",
          stepBudgetNotice,
        )
      : null;
    if (exhaustedMaxSteps) {
      pendingAssistantResponse = {
        ...pendingAssistantResponse,
        parts: budgetReceipt
          ? [
              ...pendingAssistantResponse.parts,
              syntheticTerminalTextPart(budgetReceipt),
            ]
          : pendingAssistantResponse.parts,
        metadata: {
          ...pendingAssistantResponse.metadata,
          syntheticTerminalText: budgetReceipt,
          turnError: stepBudgetNotice,
        },
      };
    }

    const managedMissingNoticeNeedsText = Boolean(
      managedMissingTerminalNotice &&
      !extractPlainText(pendingAssistantResponse.parts).trim(),
    );
    const managedReceipt =
      managedMissingTerminalNotice && managedMissingNoticeNeedsText
        ? createSyntheticTerminalTextReceipt(
            workflowRunId,
            "managed-terminal",
            managedMissingTerminalNotice,
          )
        : null;
    const compactionReceipt =
      explicitStopCause === "compaction_unconfirmed" &&
      !extractPlainText(pendingAssistantResponse.parts).trim()
        ? createSyntheticTerminalTextReceipt(
            workflowRunId,
            "setup-error",
            compactionUnconfirmedNotice,
          )
        : null;
    if (executionVerificationNotice) {
      pendingAssistantResponse = {
        ...pendingAssistantResponse,
        parts: compactionReceipt
          ? [
              ...pendingAssistantResponse.parts,
              syntheticTerminalTextPart(compactionReceipt),
            ]
          : pendingAssistantResponse.parts,
        metadata: {
          ...pendingAssistantResponse.metadata,
          ...(explicitStopCause === "compaction_unconfirmed"
            ? { syntheticTerminalText: compactionReceipt }
            : {}),
          turnError: executionVerificationNotice,
          // A known provider estimate is distinct from unconfirmed wallet
          // settlement; do not relabel a known estimate as a lower bound.
          ...(explicitStopCause === "usage_unverified"
            ? { usageCostUnverified: true as const }
            : {}),
        },
      };
    }
    if (managedMissingTerminalNotice && !executionVerificationNotice) {
      pendingAssistantResponse = {
        ...pendingAssistantResponse,
        parts: managedReceipt
          ? [
              ...pendingAssistantResponse.parts,
              syntheticTerminalTextPart(managedReceipt),
            ]
          : pendingAssistantResponse.parts,
        metadata: {
          ...pendingAssistantResponse.metadata,
          syntheticTerminalText: managedReceipt,
          turnError: managedMissingTerminalNotice,
        },
      };
    }

    const finishedNaturally = completionOutcome === "succeeded";

    const finalTurnDurationMs =
      pendingAssistantResponse.metadata?.turnDurationMs ??
      Math.max(0, Date.now() - originTurnStartedAt);
    if (
      !isManagedAutomatedRun &&
      finishedNaturally &&
      finalTurnDurationMs >= 5 * 60 * 1000
    ) {
      await notifyBackgroundTaskCompletedStep({
        userId: options.userId,
        workflowRunId,
        chatId: options.chatId,
        durationMs: finalTurnDurationMs,
        stepsCount:
          pendingAssistantResponse.metadata?.stepBreakdown?.length ??
          stepOffset + stepTimings.length,
        costUsd: pendingAssistantResponse.metadata?.totalMessageCost,
      }).catch(() => {});
    }
    const commitPartId = `${assistantId}:commit`;
    const prPartId = `${assistantId}:pr`;
    const repoOwner = runtime?.repoOwner;
    const repoName = runtime?.repoName;
    let didUpdateGitData = false;
    let gitPresentationAvailable = true;
    const interruptedGitNotice =
      "Automatic action did not start because the live update was interrupted.";

    let autoCommitResult: Awaited<ReturnType<typeof runAutoCommitStep>> | null =
      null;

    const canAutoCommit =
      !options.prReviewRunId &&
      !options.automationRunId &&
      finishedNaturally &&
      !options.readOnlyGithub &&
      !options.sandboxFreeOnly &&
      (options.autoCommitEnabled ?? modelRuntime.autoCommitEnabled) &&
      sandboxState != null &&
      repoOwner != null &&
      repoName != null;

    if (canAutoCommit && sandboxState) {
      const hasAutoCommitChanges = await hasAutoCommitChangesStep({
        sandboxState,
      });

      if (hasAutoCommitChanges) {
        const pendingCommitPart: WebAgentCommitDataPart = {
          type: "data-commit",
          id: commitPartId,
          data: { status: "pending" },
        };
        pendingAssistantResponse = upsertAssistantDataPart(
          pendingAssistantResponse,
          pendingCommitPart,
        );
        gitPresentationAvailable = await sendDataPart(
          writable,
          pendingCommitPart,
        );
        // Preserve existing effect boundary: an unacknowledged pending
        // marker must never newly authorize a Git mutation. Record the
        // action as not attempted while keeping the completed model output.
        if (gitPresentationAvailable) {
          autoCommitResult = await runAutoCommitStep({
            userId: options.userId,
            sessionId: options.sessionId,
            sessionTitle: runtime?.sessionTitle ?? "",
            repoOwner,
            repoName,
            sandboxState,
          });
          shouldRefreshCachedDiff = true;
        } else {
          autoCommitResult = {
            committed: false,
            pushed: false,
            error: interruptedGitNotice,
          };
        }

        const resolvedCommitPart: WebAgentCommitDataPart = {
          type: "data-commit",
          id: commitPartId,
          data: buildCommitData(autoCommitResult, repoOwner, repoName),
        };
        pendingAssistantResponse = upsertAssistantDataPart(
          pendingAssistantResponse,
          resolvedCommitPart,
        );
        if (gitPresentationAvailable) {
          gitPresentationAvailable = await sendDataPart(
            writable,
            resolvedCommitPart,
          );
        }
        didUpdateGitData = true;
      } else {
        autoCommitResult = {
          committed: false,
          pushed: false,
        };
      }
    }

    const canAutoCreatePr =
      gitPresentationAvailable &&
      autoCommitResult != null &&
      !autoCommitResult.error &&
      (autoCommitResult.pushed || !autoCommitResult.committed);

    if (
      canAutoCommit &&
      sandboxState &&
      (options.autoCreatePrEnabled ?? modelRuntime.autoCreatePrEnabled)
    ) {
      if (canAutoCreatePr) {
        const pendingPrPart: WebAgentPrDataPart = {
          type: "data-pr",
          id: prPartId,
          data: { status: "pending" },
        };
        pendingAssistantResponse = upsertAssistantDataPart(
          pendingAssistantResponse,
          pendingPrPart,
        );
        gitPresentationAvailable = await sendDataPart(writable, pendingPrPart);
        const autoPrResult = gitPresentationAvailable
          ? await runAutoCreatePrStep({
              userId: options.userId,
              sessionId: options.sessionId,
              sessionTitle: runtime?.sessionTitle ?? "",
              repoOwner,
              repoName,
              sandboxState,
            })
          : {
              created: false,
              syncedExisting: false,
              skipped: true,
              skipReason: interruptedGitNotice,
            };

        const resolvedPrPart: WebAgentPrDataPart = {
          type: "data-pr",
          id: prPartId,
          data: buildPrData(autoPrResult),
        };
        pendingAssistantResponse = upsertAssistantDataPart(
          pendingAssistantResponse,
          resolvedPrPart,
        );
        if (gitPresentationAvailable) {
          shouldRefreshCachedDiff = true;
          await sendDataPart(writable, resolvedPrPart);
        }
        didUpdateGitData = true;
      } else {
        const skippedPrPart: WebAgentPrDataPart = {
          type: "data-pr",
          id: prPartId,
          data: {
            status: "skipped",
            skipReason: !gitPresentationAvailable
              ? interruptedGitNotice
              : (autoCommitResult?.error ??
                "Auto-commit did not leave origin in sync with HEAD"),
          },
        };
        pendingAssistantResponse = upsertAssistantDataPart(
          pendingAssistantResponse,
          skippedPrPart,
        );
        if (gitPresentationAvailable) {
          await sendDataPart(writable, skippedPrPart);
        }
        didUpdateGitData = true;
      }
    }

    if (didUpdateGitData) {
      await persistAssistantMessage(
        options.chatId,
        pendingAssistantResponse,
        workflowRunId,
      );
    }

    // Final atomic persist: saves the final assistant message (including
    // usage metadata and any commit/PR data parts), clears activeStreamId,
    // and finalizes the chat status in one atomic transaction.
    // Retried by the Workflow engine on transient database outage.
    if (invalidReviewSubmission) {
      pendingAssistantResponse = {
        ...pendingAssistantResponse,
        metadata: {
          ...pendingAssistantResponse.metadata,
          syntheticTerminalText: null,
          turnError: invalidReviewSubmissionNotice,
          ...(reviewSubmissionDiagnostic ? { reviewSubmissionDiagnostic } : {}),
        },
      };
    }
    const committed = knownTerminalFailureNotice
      ? await persistFinalAssistantMessage(
          options.chatId,
          pendingAssistantResponse,
          workflowRunId,
          "failed",
        )
      : await persistFinalAssistantMessage(
          options.chatId,
          pendingAssistantResponse,
          workflowRunId,
        );
    if (committed === false) {
      // The final write did not own this chat. Do not finish the new run,
      // drain its queue, publish its review, or reconcile its session status.
      lostStreamOwnership = true;
      workflowStatus = "aborted";
      return;
    }
    didPersistFinalCompletion = true;
    if (invalidReviewSubmission) {
      workflowStatus = "failed";
      await sendStepBudgetNotice(
        writable,
        invalidReviewSubmissionNotice,
        false,
      ).catch(() => {});
    }
    if (exhaustedMaxSteps) {
      workflowStatus = "failed";
      await sendStepBudgetNotice(
        writable,
        stepBudgetNotice,
        budgetNoticeNeedsText,
        budgetReceipt,
      ).catch(() => {});
    }

    if (executionVerificationNotice) {
      workflowStatus = "failed";
      if (compactionReceipt) {
        await sendTextMessage(
          writable,
          "setup-error",
          executionVerificationNotice,
          compactionReceipt,
        ).catch(() => {});
      } else {
        await sendStepBudgetNotice(
          writable,
          executionVerificationNotice,
          false,
        ).catch(() => {});
      }
    }
    if (managedMissingTerminalNotice && !executionVerificationNotice) {
      workflowStatus = "failed";
      await sendStepBudgetNotice(
        writable,
        managedMissingTerminalNotice,
        managedMissingNoticeNeedsText,
        managedReceipt,
      ).catch(() => {});
    }

    await Promise.all([
      clearActiveStream(options.chatId, workflowRunId).catch((err) => {
        console.warn(
          "[workflow] Best-effort clearActiveStream failed after completion:",
          err,
        );
      }),
      releaseUserBillingTurnStep(options.userId, workflowRunId).catch((err) => {
        console.warn(
          "[workflow] Best-effort releaseUserBillingTurnStep failed after completion:",
          err,
        );
      }),
      ...(sandboxState && shouldRefreshCachedDiff
        ? [
            refreshDiffCache(options.sessionId, sandboxState).catch((err) => {
              console.warn(
                "[workflow] Best-effort refreshDiffCache failed after completion:",
                err,
              );
            }),
          ]
        : sandboxState
          ? [
              backupSessionWorkspaceStep(options.sessionId, sandboxState).catch(
                (err) => {
                  console.warn(
                    "[workflow] Best-effort backupSessionWorkspaceStep failed after completion:",
                    err,
                  );
                },
              ),
            ]
          : []),
    ]);

    telemetry.recordStep("reconcileSessionStatusStep");
    // Preserve the same independently retryable session/telemetry writes,
    // but settle a known budget stop as failed from the outset.
    const terminalTelemetry = telemetry.snapshot({
      modelId: modelId ?? selectedModelId ?? null,
      finishReason: terminalStopCause,
    });
    const happyPathResult = await (
      knownTerminalFailureNotice
        ? reconcileSessionStatusStep(
            options.sessionId,
            "failed",
            terminalTelemetry,
            knownTerminalFailureNotice,
          )
        : reconcileSessionStatusStep(
            options.sessionId,
            "completed",
            terminalTelemetry,
          )
    ).catch((err) => {
      console.warn(
        "[workflow] Best-effort reconcileSessionStatusStep failed after completion:",
        err,
      );
      return { reconciled: false, telemetryPersisted: false };
    });
    didReconcileSessionStatus = happyPathResult.reconciled;
    didRecordWorkflowTelemetry = happyPathResult.telemetryPersisted;

    const canChainNextQueuedTurn = canChainQueuedUserTurn({
      ...turnCompletionInput,
      isManagedAutomatedRun,
    });

    if (canChainNextQueuedTurn) {
      await startNextQueuedWorkflowStep({
        chatId: options.chatId,
        sessionId: options.sessionId,
        userId: options.userId,
        requestUrl: options.requestUrl,
        authSession: options.authSession,
        ...(options.maxSteps !== undefined
          ? { maxSteps: options.maxSteps }
          : {}),
        ...(options.teamRoleModels
          ? { teamRoleModels: options.teamRoleModels }
          : {}),
        ...(options.autoCommitEnabled !== undefined
          ? { autoCommitEnabled: options.autoCommitEnabled }
          : {}),
        ...(options.autoCreatePrEnabled !== undefined
          ? { autoCreatePrEnabled: options.autoCreatePrEnabled }
          : {}),
      }).catch((err) => {
        console.warn(
          "[workflow] Best-effort startNextQueuedWorkflowStep failed after completion:",
          err,
        );
      });
    }

    await sendFinish(writable)
      .then(() => closeStream(writable))
      .catch((err) => {
        console.warn(
          "[workflow] Best-effort sendFinish/closeStream failed after completion:",
          err,
        );
      });
    streamClosed = true;

    workflowStatus = wasAborted
      ? "aborted"
      : knownTerminalFailureNotice
        ? "failed"
        : "completed";
  } catch (error) {
    if (didPersistFinalCompletion) {
      console.warn(
        "[workflow] Post-completion error ignored because final assistant message was already persisted:",
        error,
      );
      workflowStatus = wasAborted
        ? "aborted"
        : knownTerminalFailureNotice
          ? "failed"
          : "completed";
    } else {
      workflowStatus = wasAborted ? "aborted" : "failed";
      caughtError = error;

      // Aborts are user-initiated, never a "repeating issue." For anything
      // else, check whether this chat has already failed with the same
      // error category recently -- lets both the setup-error text below
      // and the final thrown error (see the `if (caughtError)` block after
      // the try/finally) tell the user this looks deterministic rather
      // than a one-off, instead of the generic "please try again."
      const errorCategory = wasAborted ? "aborted" : classifyChatError(error);
      if (errorCategory !== "aborted") {
        isRepeatFailure = await checkIsRepeatFailureStep(
          options.chatId,
          errorCategory,
          workflowRunId,
          modelId ?? null,
        );
      }

      if (totalUsage) {
        pendingAssistantResponse = {
          ...pendingAssistantResponse,
          metadata: {
            ...pendingAssistantResponse.metadata,
            totalMessageUsage: totalUsage,
          },
        };
      }

      const errorText = getSetupErrorMessage(error, isRepeatFailure);
      if (
        errorCategory !== "durable_step_lost" &&
        pendingAssistantResponse.parts.length === 0
      ) {
        const recovered = await getPersistedAssistantMessageStep(
          options.chatId,
          assistantId,
        );
        if (recovered && recovered.parts.length > 0) {
          pendingAssistantResponse = {
            ...recovered,
            metadata: {
              ...recovered.metadata,
              ...pendingAssistantResponse.metadata,
            },
          };
        }
      }
      const hasVisibleFailureContext = Boolean(
        extractPlainText(pendingAssistantResponse.parts).trim(),
      );
      const failureReceipt =
        !hasVisibleFailureContext &&
        errorCategory !== "aborted" &&
        errorCategory !== "durable_step_lost"
          ? createSyntheticTerminalTextReceipt(
              workflowRunId,
              "setup-error",
              errorText,
            )
          : null;
      if (!hasVisibleFailureContext && errorCategory !== "aborted") {
        // Keep already persisted reasoning/tool evidence, but a user with
        // no actual answer still needs a visible, durable error message.
        pendingAssistantResponse = {
          ...pendingAssistantResponse,
          parts: [
            ...pendingAssistantResponse.parts,
            failureReceipt
              ? syntheticTerminalTextPart(failureReceipt)
              : { type: "text", text: errorText },
          ],
          metadata: {
            ...pendingAssistantResponse.metadata,
            syntheticTerminalText: failureReceipt,
            turnError: errorText,
          },
        };
        if (!streamClosed && errorCategory !== "durable_step_lost") {
          await sendTextMessage(
            writable,
            "setup-error",
            errorText,
            failureReceipt,
          ).catch(() => {});
        }
      } else if (
        pendingAssistantResponse.parts.length > 0 &&
        errorCategory !== "aborted"
      ) {
        pendingAssistantResponse = {
          ...pendingAssistantResponse,
          metadata: {
            ...pendingAssistantResponse.metadata,
            syntheticTerminalText: null,
            turnError: errorText,
          },
        };
      }

      if (errorCategory === "durable_step_lost") {
        const settled = await persistUnconfirmedAssistantFailureStep(
          options.chatId,
          pendingAssistantResponse,
          workflowRunId,
          errorText,
        ).catch(() => ({ kind: "error" as const }));
        if (settled.kind === "conflict") {
          // Exact assistant/run ownership moved or the user cancelled.
          // Match normal final-persist conflict: only our own fenced cleanup
          // and accounting may continue, not the newer chat's finalization.
          lostStreamOwnership = true;
          workflowStatus = "aborted";
          return;
        }
        if (settled.kind === "settled") {
          pendingAssistantResponse = settled.message;
          // Do not replace run-only totalUsage with cumulative checkpoint
          // usage; continuation segments already accounted prior receipts.
          if (
            !streamClosed &&
            !hasVisibleFailureContext &&
            extractPlainText(settled.message.parts).trim() === errorText
          ) {
            await sendTextMessage(writable, "setup-error", errorText).catch(
              () => {},
            );
          }
        }
        // A conflicting/missing owner cannot authorize a generic stale upsert.
      } else if (pendingAssistantResponse.parts.length > 0) {
        await persistAssistantMessage(
          options.chatId,
          pendingAssistantResponse,
          workflowRunId,
        );
      }

      if (!wasAborted && !options.automationRunId && !options.prReviewRunId) {
        await notifyChatFailedStep({
          userId: options.userId,
          workflowRunId,
          chatId: options.chatId,
          errorSummary: errorText,
          stepsCompleted:
            pendingAssistantResponse.metadata?.stepBreakdown?.length,
          durationMs: pendingAssistantResponse.metadata?.turnDurationMs,
        }).catch(() => {});
      }
    }
  } finally {
    try {
      // On unexpected errors, still clear the active stream and close
      // so the chat is never permanently marked as streaming.
      if (!streamClosed) {
        await Promise.all([
          clearActiveStream(options.chatId, workflowRunId).catch(() => {}),
          releaseUserBillingTurnStep(options.userId, workflowRunId).catch(
            () => {},
          ),
          sendFinish(writable)
            .then(() => closeStream(writable))
            .catch(() => {}),
        ]);
      }
      if (!continuedToNextSegment && !lostStreamOwnership) {
        const terminalState =
          workflowStatus === "failed" || caughtError ? "failed" : "completed";
        // Known, atomically settled step-budget failures were already
        // reconciled with the correct terminal state above. Retry only a
        // missing write; unexpected failures keep the existing retry policy.
        const terminalStateChanged =
          terminalState === "failed" &&
          !(
            knownTerminalFailureNotice &&
            didPersistFinalCompletion &&
            !caughtError
          );
        if (
          workflowStatus !== "aborted" &&
          (!didReconcileSessionStatus ||
            !didRecordWorkflowTelemetry ||
            terminalStateChanged)
        ) {
          // Capture prior flags before mutating so the task short-circuits
          // below reflect what was actually persisted on the happy path.
          const needsReconcile = decideTerminalReconcileNeeded({
            reconciled: didReconcileSessionStatus,
            failed: terminalStateChanged,
          });
          const needsTelemetry = decideTerminalTelemetryNeeded({
            telemetryPersisted: didRecordWorkflowTelemetry,
            failed: terminalStateChanged,
          });
          didReconcileSessionStatus = true;
          didRecordWorkflowTelemetry = true;
          telemetry.recordStep("reconcileSessionStatusStep");
          const finishReason = resolveTerminalTelemetryRetryStopCause({
            resolvedCause: terminalStopCause,
            terminalFailed: terminalState === "failed",
            unexpectedFailure: Boolean(caughtError),
          });
          const snapshot = telemetry.snapshot({
            modelId: modelId ?? selectedModelId ?? null,
            finishReason,
          });
          // Telemetry is recorded at most once per terminal state; a failed
          // terminal state after a completed happy-path row still writes an
          // error row (upsert) so the failure is observable. The session-status
          // write is independent and guarded so a DB outage cannot mask the
          // original error or skip the cleanup below.
          const telemetryTask = !needsTelemetry
            ? Promise.resolve()
            : (async () => {
                try {
                  didRecordWorkflowTelemetry =
                    await recordTerminalWorkflowTelemetryStep(snapshot);
                } catch (err) {
                  didRecordWorkflowTelemetry = false;
                  console.warn(
                    "[workflow] Best-effort recordWorkflowRunTelemetry failed:",
                    err,
                  );
                }
              })();
          const failureReason =
            terminalState === "failed"
              ? knownTerminalFailureNotice && didPersistFinalCompletion
                ? knownTerminalFailureNotice
                : extractSessionFailureReason(caughtError, workflowStatus)
              : undefined;
          const reconcileTask = !needsReconcile
            ? Promise.resolve()
            : reconcileSessionStatusStep(
                options.sessionId,
                terminalState,
                undefined,
                failureReason,
              ).catch((err) => {
                console.warn(
                  "[workflow] Best-effort reconcileSessionStatusStep failed:",
                  err,
                );
              });
          await Promise.all([telemetryTask, reconcileTask]);
        }
        if (!skipSandboxLifecycle && sandboxState) {
          await kickSandboxLifecycleStep(options.sessionId);
        }
        if (options.automationRunId || options.prReviewRunId) {
          // Both unattended job types report only the terminal tool-free
          // result, never earlier progress or an unfinished tool step.
          const reportedAutomationFailure =
            automationReportedFailureText !== undefined &&
            didPersistFinalCompletion &&
            !caughtError &&
            workflowStatus === "failed";
          const assistantText = reportedAutomationFailure
            ? (automationReportedFailureText ?? "")
            : selectManagedTerminalText({
                completionOutcome,
                reply: pendingAssistantResponse,
                usesReviewSubmission,
                verifiedReviewSubmissionText,
              });
          const missingManagedRunResult = !assistantText.trim();
          const finalStatus: "completed" | "failed" | "aborted" =
            workflowStatus === "aborted"
              ? "aborted"
              : workflowStatus === "failed" ||
                  caughtError ||
                  missingManagedRunResult
                ? "failed"
                : "completed";
          await finalizeAutomationOrPrReviewRunStep(
            withoutUndefined({
              ...(options.automationRunId
                ? { automationRunId: options.automationRunId }
                : {}),
              ...(options.automationId
                ? { automationId: options.automationId }
                : {}),
              ...(options.prReviewRunId
                ? { prReviewRunId: options.prReviewRunId }
                : {}),
              ...(options.isMentionCustomTask
                ? { isMentionCustomTask: true }
                : {}),
              workflowRunId,
              chatId: options.chatId,
              userId: options.userId,
              ...(managedClosureSettledOriginRunId
                ? { managedClosureSettledOriginRunId }
                : {}),
              workflowStatus: finalStatus,
              assistantText,
              ...(reportedAutomationFailure
                ? { automationReportedFailure: true }
                : {}),
              ...(options.prReviewRunId && !options.isMentionCustomTask
                ? {
                    reviewCoverageEvidence: collectReviewCoverageEvidence(
                      pendingAssistantResponse.parts,
                    ),
                  }
                : {}),
              ...(caughtError
                ? { errorMessage: serializeErrorForDiagnostics(caughtError) }
                : missingManagedRunResult && finalStatus !== "aborted"
                  ? {
                      errorMessage:
                        setupBlockedReason ??
                        (terminalStopCause === "compaction_unconfirmed"
                          ? compactionUnconfirmedNotice
                          : terminalStopCause === "settlement_unconfirmed"
                            ? settlementUnconfirmedNotice
                            : terminalStopCause === "usage_unverified"
                              ? "The model’s complete usage cost could not be verified."
                              : undefined) ??
                        managedMissingTerminalNotice ??
                        (invalidReviewSubmission
                          ? invalidReviewSubmissionNotice
                          : exhaustedMaxSteps || managedTerminalStepAttempted
                            ? "The run reached its execution step budget without a valid terminal result. Open the run chat for details."
                            : "The run ended without a verified terminal result. Open the run chat for details."),
                    }
                  : {}),
              costUsd: pendingAssistantResponse.metadata?.totalMessageCost ?? 0,
              inputTokens: totalUsage?.inputTokens ?? 0,
              outputTokens: totalUsage?.outputTokens ?? 0,
              durationMs: Math.max(
                0,
                Date.now() -
                  (options.originTurnStartedAt ?? runStartedAt.getTime()),
              ),
            }),
          ).catch(() => {});
        }
      }
    } finally {
      const runFinishedAt = new Date();
      await Promise.all([
        recordWorkflowUsage(
          options.userId,
          modelId,
          totalUsage,
          pendingAssistantResponse,
          previousResponseMessage,
          {
            workflowRunId,
            chatId: options.chatId,
            sessionId: options.sessionId,
            status: workflowStatus,
            startedAt: runStartedAt.toISOString(),
            finishedAt: runFinishedAt.toISOString(),
            totalDurationMs: runFinishedAt.getTime() - runStartedAt.getTime(),
            stepTimings,
            // Only the exact initially admitted native run can make this
            // observation. A transferred or superseded origin has no verified
            // terminal whole-turn outcome and is deliberately omitted.
            ...(snapTrainingOriginUserMessageId &&
            !continuedToNextSegment &&
            !lostStreamOwnership
              ? {
                  snapTrainingExecution: {
                    userMessageId: snapTrainingOriginUserMessageId,
                    outcome:
                      wasAborted || wasTimedOut || workflowStatus === "aborted"
                        ? ("interrupted" as const)
                        : caughtError || workflowStatus === "failed"
                          ? ("failed" as const)
                          : didPersistFinalCompletion &&
                              completionOutcome === "succeeded"
                            ? ("finished" as const)
                            : ("interrupted" as const),
                  },
                }
              : {}),
            errorMessage: caughtError
              ? serializeErrorForDiagnostics(caughtError)
              : knownTerminalFailureNotice &&
                  didPersistFinalCompletion &&
                  workflowStatus === "failed"
                ? knownTerminalFailureNotice
                : undefined,
          },
        ),
        ...(continuedToNextSegment || lostStreamOwnership
          ? []
          : [
              runPostTurnPluginsStep({
                userId: options.userId,
                sessionId: options.sessionId,
                chatId: options.chatId,
                workflowRunId,
                status: workflowStatus,
              }),
            ]),
      ]);
    }
  }

  if (caughtError) {
    // Log the real error server-side for debugging, but never let its raw
    // text (which can carry gateway response bodies, stack traces, or
    // other infrastructure detail) escape the workflow. Anything that
    // observes this run's failure -- the Workflow SDK's stream, a client
    // reconnect, etc. -- only ever sees the sanitized message.
    console.error("[workflow] agent run failed:", caughtError);
    throw new Error(toFriendlyChatErrorText(caughtError, isRepeatFailure), {
      cause: caughtError,
    });
  }
}

// Last-resort backstop, NOT the primary fix. The primary fix for
// runaway multi-tool-call turns is the "Tool-Call Economy" section in
// packages/agent/system-prompt.ts (no blind retries, capped
// verification loops, no redundant re-reads) -- that's what should stop
// a turn from spiraling into 20+ tool calls in the first place.
// This constant just caps the absolute worst case if the prompt fix
// doesn't fully prevent a loop, so one turn can never again burn
// through most/all of a plan's credit in one shot like the incident
// where two turns with 21-24 tool calls each drained ~$9 of a user's
// $10 Plus-plan grant in under 25 minutes. Set high on purpose so it
// never interferes with legitimate heavy single-turn work -- it should
// almost never fire.
const MAX_TURN_SPEND_CENTS = 5000;

type PendingStepDebit = {
  // A decimal string survives durable step serialization unchanged.
  costUsd: number | string;
  modelCreditQuote?: string;
  billingReference: string;
  modelId?: string;
  description?: string;
};

async function flushStepDebitsStep(
  userId: string,
  debits: PendingStepDebit[],
): Promise<void> {
  "use step";

  if (debits.length === 0) return;
  const { recordBillableUsage } = await import("@/lib/billing/credit-ledger");
  // Do not allow one rejected write to let terminal cleanup or a retry
  // overtake another in-flight debit. Each retry keeps its original reference.
  const outcomes = await Promise.allSettled(
    debits.map(async (entry) =>
      recordBillableUsage(userId, Number(entry.costUsd), {
        billingReference: entry.billingReference,
        ...(entry.modelCreditQuote !== undefined
          ? { modelCreditQuote: entry.modelCreditQuote }
          : {}),
        ...(entry.description ? { description: entry.description } : {}),
        ...(entry.modelId ? { modelId: entry.modelId } : {}),
      }),
    ),
  );
  if (outcomes.some((outcome) => outcome.status === "rejected"))
    throw new Error("Usage settlement unconfirmed");
}

const runAgentStep = async (
  messages: ModelMessage[],
  originalMessages: WebAgentUIMessage[],
  messageId: string,
  writable: Writable,
  workflowRunId: string,
  chatId: string,
  sessionId: string,
  userId: string,
  sessionTitle: string,
  selectedModelId: string,
  modelId: string,
  agentOptions: WorkflowAgentOptions,
  stepNumber: number,
  serializedModelCostCatalog: AvailableModel[],
  startingBalanceCents: number,
  enforceCreditBlock: boolean,
  windowBudgetCents: number | null,
  stepAttempt = 0,
  modelCreditTariff?: string,
  initialBilledTurnSpendMicros = 0,
) => {
  "use step";

  // A per-call alternative Gateway cannot attest the managed circuit.
  const managedCircuitBaseURL =
    typeof agentOptions.model === "object" && agentOptions.model?.gatewayConfig
      ? undefined
      : process.env.GATEWAY_BASE_URL;
  const circuitExhaustion = (error: unknown) =>
    exhaustedManagedGatewayCircuitRequestIds(
      error,
      managedCircuitBaseURL,
      modelId,
    );
  const terminalProvider = (error: unknown) =>
    circuitExhaustion(error) !== null || isTerminalProviderApiError(error);

  // This logical step may safely retry before any visible output/tool.
  // Keep its first historical reference stable, but distinguish separately
  // metered provider attempts from a replay of the same attempt.
  const mainStepBillingReference = `${workflowRunId}:main-step:${stepNumber}${
    stepAttempt > 0 ? `:retry:${stepAttempt}` : ""
  }`;
  const stepStartedAt = new Date();
  const { createAgentPhaseClock } =
    await import("@/lib/chat/agent-phase-timing");
  const phaseClock = createAgentPhaseClock();
  let returnedTiming: WorkflowRunStepTiming | undefined;
  function capturePhaseTiming<T extends { stepTiming: WorkflowRunStepTiming }>(
    result: T,
  ): T {
    const cleaned = withoutUndefined(result);
    returnedTiming = cleaned.stepTiming;
    return cleaned;
  }
  const {
    billedUsageMicros,
    getQuotedModelCreditMultiplier,
    isLegacyModelCreditTariff,
    parseQuotedModelCreditMultiplier,
    providerBudgetForCredit,
    remainingProviderTurnCents,
  } = await import("@/lib/billing/model-deals");
  // Existing direct/legacy callers have no new premium policy. Real admitted
  // modern workflow calls always supply the durable string.
  const quote = (id: string) =>
    modelCreditTariff === undefined
      ? undefined
      : getQuotedModelCreditMultiplier(modelCreditTariff, id);
  const multiplierForModel = (id: string) =>
    parseQuotedModelCreditMultiplier(quote(id) ?? "1");
  const mainMultiplier = multiplierForModel(modelId);
  const legacyTariff =
    !modelCreditTariff || isLegacyModelCreditTariff(modelCreditTariff);
  let billedTurnSpendMicros = initialBilledTurnSpendMicros;
  const { webAgent } = await import("@/app/config");

  // Always resolve pricing directly inside the step from the live gateway
  // catalog (60s in-process TTL cache) rather than reading a catalog passed
  // through the workflow step-argument serializer, which can corrupt floats.
  phaseClock.mark("catalog");
  let modelCostCatalog: AvailableModel[] = [];
  try {
    const { fetchModelCostCatalog } = await import("@/lib/models-with-context");
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const liveCatalog = await fetchModelCostCatalog();
        if (liveCatalog.length > 0 || attempt === 3) {
          modelCostCatalog = liveCatalog;
          break;
        }
      } catch (error) {
        if (attempt === 3) {
          console.error(
            "[workflow] Failed to fetch live model pricing catalog inside runAgentStep:",
            error,
          );
        } else {
          await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
        }
      }
    }
  } catch (error) {
    console.error(
      "[workflow] Failed to load live model pricing catalog inside runAgentStep:",
      error,
    );
  }
  if (modelCostCatalog.length === 0 && serializedModelCostCatalog.length > 0) {
    modelCostCatalog = serializedModelCostCatalog;
  }

  phaseClock.mark("setup");
  const abortController = new AbortController();
  const stopMonitor = startStopMonitor(
    workflowRunId,
    abortController,
    userId,
    chatId,
    enforceCreditBlock,
  );
  // Workflow steps can spend minutes inside a model/tool call. Keep the
  // per-user billing lease alive so a legitimate long turn cannot be stolen,
  // while a crashed process still becomes reclaimable after the lease expires.
  const billingHeartbeat = setInterval(() => {
    // dynamic: keeps postgres out of the static workflow graph
    void import("@/lib/db/sessions")
      .then((m) => m.touchChatRunHeartbeat(chatId, workflowRunId))
      .catch(() => {});
    void import("@/lib/billing/credit-ledger")
      .then((m) => m.heartbeatUserBillingTurn(userId, workflowRunId))
      .catch((error) => {
        console.error("[workflow] billing lease heartbeat failed:", error);
      });
  }, 30_000);

  // Real-time per-step billing: debited immediately after each model
  // step finishes (see the messageMetadata "finish-step" handler below)
  // instead of only once as a lump sum at the very end of the whole
  // turn (the old chat-post-finish.ts behavior). `remainingBalanceCents`
  // is a plain in-memory counter mutated synchronously inside the
  // "finish-step" callback -- messageMetadata's type signature is sync
  // (no Promise support), so the abort decision can't depend on an
  // awaited DB round-trip without risking it firing a step late. The
  // actual ledger writes are queued in `pendingDebits` and flushed with
  // Promise.all before this step function returns, so they're still
  // durably committed before any workflow checkpoint.
  let remainingBalanceCents = startingBalanceCents;
  let remainingWindowBudgetCents = windowBudgetCents;
  let creditExhausted = false;
  let windowExhausted = false;
  // Billing persistence promises are flushed before this durable step
  // returns. The database owns sub-cent carry and idempotency.
  const pendingDebits: Promise<void>[] = [];
  const failedDebits: PendingStepDebit[] = [];
  const recordDebit = (
    costUsd: number,
    opts: {
      billingReference: string;
      modelId?: string | null;
      description?: string;
    },
  ) => {
    const modelCreditQuote = opts.modelId ? quote(opts.modelId) : undefined;
    const multiplier = opts.modelId ? multiplierForModel(opts.modelId) : 1;
    billedTurnSpendMicros += billedUsageMicros(costUsd, multiplier);
    pendingDebits.push(
      (async () => {
        const { recordBillableUsage } =
          await import("@/lib/billing/credit-ledger");
        const entryOpts = {
          billingReference: opts.billingReference,
          ...(modelCreditQuote !== undefined ? { modelCreditQuote } : {}),
          description: opts.description,
          ...(opts.modelId ? { modelId: opts.modelId } : {}),
        };
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            const debitResult = await recordBillableUsage(
              userId,
              costUsd,
              entryOpts,
            );
            if (
              typeof debitResult?.balanceCents === "number" &&
              Number.isFinite(debitResult.balanceCents)
            ) {
              remainingBalanceCents = Math.min(
                remainingBalanceCents,
                debitResult.balanceCents,
              );
              if (enforceCreditBlock && remainingBalanceCents <= 0) {
                creditExhausted = true;
              }
            }
            return;
          } catch (err) {
            if (attempt === 3) {
              console.error(
                "[workflow] recordDebit failed after 3 attempts; deferring to post-step flush:",
                err,
              );
              failedDebits.push({
                costUsd: String(costUsd),
                billingReference: opts.billingReference,
                ...(modelCreditQuote !== undefined ? { modelCreditQuote } : {}),
                ...(opts.modelId ? { modelId: opts.modelId } : {}),
                ...(opts.description ? { description: opts.description } : {}),
              });
              return;
            }
            await delay(attempt * 100);
          }
        }
      })(),
    );
  };
  // Fallback segment for subagent billing references when a usage report
  // arrives without a subagentStepId -- unique within this step execution
  // only (it restarts on a replay). The real task-tool path always sends
  // an id; see buildSubagentBillingReference.
  const explicitCapCents =
    typeof agentOptions.maxTurnSpendCents === "number" &&
    agentOptions.maxTurnSpendCents > 0
      ? agentOptions.maxTurnSpendCents
      : null;
  // Legacy handoffs never acquire the new explicit billed-dollar cap, and
  // their previous raw cost remains the historical cap authority.
  const explicitBilledCapCents = legacyTariff ? null : explicitCapCents;
  const effectiveMaxTurnSpendCents =
    legacyTariff && explicitCapCents !== null
      ? Math.min(MAX_TURN_SPEND_CENTS, explicitCapCents)
      : MAX_TURN_SPEND_CENTS;
  let turnSpendCapped = false;
  let subagentStepSeq = 0;
  let totalMessageCost: number | undefined;
  const remainingTurnForMultiplier = (multiplier: number) =>
    remainingProviderTurnCents({
      rawCostUsd: totalMessageCost ?? 0,
      rawCapCents: effectiveMaxTurnSpendCents,
      billedCostMicros: billedTurnSpendMicros,
      billedCapCents: explicitBilledCapCents,
      multiplier,
    });
  const turnCostExhausted = () => remainingTurnForMultiplier(1) <= 0;
  let subagentCostThisStep = 0;
  let imageCostThisStep = 0;
  // Real-time subagent budget guard (framework SubagentBudgetGuard):
  // shares these same in-memory counters with the main model, so
  // subagent spend eats the same window/balance budgets mid-turn, AND
  // writes real-time ledger debits per subagent step into `pendingDebits`
  // so the DB ledger is always up to date during the step.
  const subagentBudgetGuard = buildSubagentBudgetGuard({
    getWindowRemainingCents: () => remainingWindowBudgetCents,
    getBalanceRemainingCents: () => remainingBalanceCents,
    getTurnRemainingCents: (id) =>
      remainingTurnForMultiplier(multiplierForModel(id)),
    getCreditMultiplier: multiplierForModel,
    getEnforceCreditBlock: () => enforceCreditBlock,
    spendCents: (costCents, costUsd, subagentModelId, subagentStepId) => {
      if (costUsd !== undefined && costUsd > 0 && subagentModelId) {
        subagentStepSeq += 1;
        subagentCostThisStep += costUsd;
        totalMessageCost = (totalMessageCost ?? 0) + costUsd;
        const seq = subagentStepSeq;
        recordDebit(costUsd, {
          // The reference must identify the (subagent, step) pair,
          // not this execution's finish order: the ledger dedupes
          // on (userId, reference) with onConflictDoNothing, so a
          // replayed step's restarted seq counter would silently
          // drop a different subagent's usage. subagentStepId is
          // the task tool call's own id plus the subagent's step
          // index -- deterministic per (subagent, step).
          billingReference: buildSubagentBillingReference({
            workflowRunId,
            stepNumber,
            subagentStepId: subagentStepId || `${seq}`,
          }),
          modelId: subagentModelId,
          description: `Subagent usage: ${subagentModelId}`,
        });
      }
      const state = applySpendToBudgets({
        remainingWindowBudgetCents,
        remainingBalanceCents,
        enforceCreditBlock,
        costCents:
          costUsd !== undefined && subagentModelId
            ? multiplierForModel(subagentModelId) === 1
              ? costCents
              : Math.ceil(
                  billedUsageMicros(
                    costUsd,
                    multiplierForModel(subagentModelId),
                  ) / 10_000,
                )
            : costCents,
      });
      remainingWindowBudgetCents = state.remainingWindowBudgetCents;
      remainingBalanceCents = state.remainingBalanceCents;
      if (state.exhaustedReason === "window") {
        windowExhausted = true;
      }
      if (state.exhaustedReason === "credit") {
        creditExhausted = true;
      }
      if (turnCostExhausted()) {
        turnSpendCapped = true;
        abortController.abort();
      }
      if (state.exhaustedReason) {
        // Stop the parent turn too: no further main-model steps are
        // affordable either. (The task tool aborts the subagent with
        // its LOCAL controller first, so its partial summary still
        // flows back through the tool result before this propagates.)
        abortController.abort();
      }
      return state;
    },
    getCost: (subagentModelId) =>
      modelCostCatalog.find((m) => m.id === subagentModelId)?.cost,
  });
  // Tripped when this turn's cumulative cost (totalMessageCost, which
  // persists across outer-loop step calls via message metadata -- see
  // the assignment below) crosses MAX_TURN_SPEND_CENTS, regardless of
  // how much account balance remains.
  // Hoisted above the try/catch/finally on purpose -- `let` inside the
  // try block would be out of scope in the `finally` below, where it
  // needs to be closed regardless of which branch ran.
  let mcpToolSet: Awaited<ReturnType<typeof createMcpToolSet>> | undefined;
  let lazyStdioTools: import("ai").ToolSet = {};
  let streamWriter: WritableStreamDefaultWriter<UIMessageChunk> | undefined;
  let coalescingWriter:
    | ReturnType<typeof createCoalescingStreamWriter<UIMessageChunk>>
    | undefined;
  let midStepCheckpointWriter:
    | ReturnType<typeof createMidStepCheckpointWriter<WebAgentUIMessage>>
    | undefined;
  let streamWriteFailed = false;
  let didWriteOutputToWritable = false;
  // Input-start/delta can be emitted before a complete tool call exists.
  // Missing provider terminal reasons must never replay uncertain effects.
  let observedInvocationToolActivity = false;
  let stepFinishedThisInvocation = false;
  let currentInvocationFinishReason: FinishReason | undefined;
  let stepMetadataUnconfirmed = false;
  let inStreamErrorText: string | undefined;
  let rawTopLevelStreamError: unknown;
  const reviewSubmissionAttestations: ReviewSubmissionAttestation[] = [];
  let reviewSubmissionAttestationUnsafe = false;
  const providerExecutedToolCallIds = new Set<string>();
  let responseMessage: WebAgentUIMessage | undefined;
  // Updated only by the live gate after an actual workspace tool request.
  let resolvedToolSandboxState: SandboxState | undefined;
  let workspaceCapacityBlocked: string | undefined;
  let workspaceRecoveryBlocked: string | undefined;
  const streamedTextById = new Map<string, string>();
  const streamedTextOrder: string[] = [];
  const streamedReasoningById = new Map<string, string>();
  const streamedReasoningOrder: string[] = [];
  let hasEmittedStepStartInInvocation = false;
  let hasEmittedFinishStepInInvocation = false;
  const liveStepToolOrder: string[] = [];
  const liveStepToolParts = new Map<
    string,
    WebAgentUIMessage["parts"][number]
  >();
  let requiredUsageUnverified = false;
  const validRequiredUsage = (tokens: number | undefined) =>
    typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0;
  let lastStepUsage: LanguageModelUsage | undefined;
  let lastStepCost: number | undefined;
  let stepFinishReasons: WebAgentStepFinishMetadata[] = [];
  let totalMessageUsage: LanguageModelUsage | undefined;
  let stepSecretRedactor: SecretRedactor | undefined;
  const usedSecretNames = new Set<string>();
  const triggeredPluginSlugs = new Set<string>();
  const trackSecretUsed = (names: string[]) => {
    for (const name of names) {
      if (name) {
        usedSecretNames.add(name);
      }
    }
  };
  let injectedSteeringMessage: ModelMessage | undefined;
  let preparedContextFingerprint: string | undefined;
  let usedContinuationCandidate = false;
  phaseClock.mark("preflight");
  const stepDiagnostics = startStepPhaseDiagnostics({
    workflowRunId,
    stepNumber,
    stepAttempt,
  });

  try {
    const {
      checkChatCancelledInternal,
      formatSteeringInboxMessage,
      runStepPreflightChecks,
    } = await import("./chat-batch-steps");

    const {
      permissionModeOverride,
      automationId: _stepAutoId,
      managedReviewScope,
      maxTurnSpendCents: _stepMaxTurnSpend,
      spendInputGrowthBytes = 0,
      continuationCandidate,
      ...restAgentOptions
    } = agentOptions;
    const preflight = await runStepPreflightChecks({
      chatId,
      workflowRunId,
      userId,
      sessionId,
      ...(managedReviewScope ? { managedReviewScope } : {}),
      ...(permissionModeOverride
        ? { overridePermissionMode: permissionModeOverride }
        : {}),
    });

    if (preflight.isCancelled) {
      console.warn(
        `[chat-workflow] Chat ${chatId} was marked cancelled or superseded in database. Skipping step ${stepNumber}.`,
      );
      abortController.abort();
      const stepFinishedAt = new Date();
      return capturePhaseTiming({
        responseMessage: undefined as WebAgentUIMessage | undefined,
        responseMessages: [] as ModelMessage[],
        finishReason: "stop" as FinishReason,
        rawFinishReason: undefined as string | undefined,
        stepUsage: undefined as LanguageModelUsage | undefined,
        stepCost: undefined as number | undefined,
        stepWasAborted: true,
        cancelledBeforeModelCall: true,
        ...(preflight.cancelledReason === "managed_pr_closed"
          ? { managedPrClosed: true as const }
          : {}),
        checkpointPersisted: true,
        postStepCancellationChecked: true,
        failedDebits: undefined as PendingStepDebit[] | undefined,
        remainingBalanceCents,
        remainingWindowBudgetCents,
        billedTurnSpendMicros,
        creditExhausted,
        windowExhausted,
        turnSpendCapped,
        stepTiming: buildStepTiming(
          stepNumber,
          stepStartedAt,
          stepFinishedAt,
          "stop",
        ),
      });
    }

    phaseClock.mark("prepare_agent");
    stepDiagnostics.mark("prepare_agent");
    injectedSteeringMessage =
      formatSteeringInboxMessage(preflight.unreadInboxMessages) ?? undefined;
    const stepMessagesWithSteering = injectedSteeringMessage
      ? [...messages, injectedSteeringMessage]
      : messages;

    const lastOriginalMessage = originalMessages.at(-1);
    const existingStepFinishReasons: WebAgentStepFinishMetadata[] =
      lastOriginalMessage?.role === "assistant"
        ? [...(lastOriginalMessage.metadata?.stepFinishReasons ?? [])]
        : [];
    const existingTotalMessageUsage =
      lastOriginalMessage?.role === "assistant"
        ? lastOriginalMessage.metadata?.totalMessageUsage
        : undefined;
    const existingTotalMessageCost =
      lastOriginalMessage?.role === "assistant"
        ? lastOriginalMessage.metadata?.totalMessageCost
        : undefined;
    const existingStepBreakdown: WebAgentStepCostBreakdown[] =
      lastOriginalMessage?.role === "assistant"
        ? [...(lastOriginalMessage.metadata?.stepBreakdown ?? [])]
        : [];
    stepFinishReasons = existingStepFinishReasons;
    totalMessageUsage = existingTotalMessageUsage;
    totalMessageCost = existingTotalMessageCost;
    if (
      initialBilledTurnSpendMicros === 0 &&
      !modelCreditTariff &&
      existingTotalMessageCost
    ) {
      billedTurnSpendMicros = billedUsageMicros(existingTotalMessageCost, 1);
    }
    let liveTurnSpeed = aggregateTurnSpeedFromSteps(existingStepBreakdown);
    let liveTps: number | null | undefined =
      liveTurnSpeed.decodeTokPerSec ?? undefined;
    let liveStepBreakdown: WebAgentStepCostBreakdown[] = [
      ...existingStepBreakdown,
    ];

    // REAL-TIME SPEND CAPPING (owner 2026-09-15: "make the usage for
    // the entry plan real time so it doesn't miscalculate -- user can
    // drain more than their usage"). The finish-step handler below only
    // reacts AFTER a step finishes; a step starting just under the limit
    // could overshoot it by its full cost. Here, BEFORE the model call:
    //  1. if even the estimated INPUT doesn't fit the remaining
    //     window/balance budget, abort this step without spending
    //     (the AbortError path below returns the same exhausted flags
    //     the reactive path sets, so the outer loop + client notice
    //     stay identical);
    //  2. otherwise clamp the model's maxOutputTokens so the worst-case
    //     OUTPUT fits what's left. Residual overshoot shrinks from one
    //     whole step to input-estimate error (cents).
    const lastStepBreakdown = existingStepBreakdown.at(-1);
    // Previous provider usage is only an eligible baseline for a same-model,
    // non-compacted prompt. A resumed or replaced context uses the old
    // first-step heuristic instead of stale token/cache measurements.
    const previousSpendUsage =
      lastStepBreakdown?.modelId === modelId &&
      !agentOptions.skipCompaction &&
      agentOptions.lastKnownInputTokens === lastStepBreakdown.usage?.inputTokens
        ? lastStepBreakdown.usage
        : undefined;
    const estimatedInputTokens = estimateNextStepInputTokens(
      previousSpendUsage,
      () => JSON.stringify(stepMessagesWithSteering).length,
      spendInputGrowthBytes +
        (injectedSteeringMessage
          ? measureUtf8JsonBytes(injectedSteeringMessage) + 1
          : 0),
    );
    const activeModel = modelCostCatalog.find((m) => m.id === modelId);
    const spendCap = computeRealtimeSpendCap({
      remainingWindowBudgetCents: providerBudgetForCredit(
        remainingWindowBudgetCents,
        mainMultiplier,
      ),
      remainingTurnBudgetCents: remainingTurnForMultiplier(mainMultiplier),
      requireKnownPricing:
        (mainMultiplier > 0 && mainMultiplier !== 1) ||
        (typeof agentOptions.maxTurnSpendCents === "number" &&
          agentOptions.maxTurnSpendCents > 0),
      modelMaxOutputTokens: activeModel?.max_output_tokens,
      remainingBalanceCents:
        providerBudgetForCredit(remainingBalanceCents, mainMultiplier) ??
        remainingBalanceCents,
      enforceCreditBlock: enforceCreditBlock && mainMultiplier !== 0,
      estimatedInputTokens,
      lastStepUsage: previousSpendUsage,
      cost: activeModel?.cost,
    });
    if (spendCap.blockReason === "unpriced") {
      throw new FatalError(
        toSafeChatError(MODEL_PRICING_UNAVAILABLE_NOTICE).message,
      );
    }
    if (spendCap.blockReason === "turn") {
      turnSpendCapped = true;
      abortController.abort();
      throw new DOMException(
        "Turn spend cap reached before step start",
        "AbortError",
      );
    }
    if (spendCap.blockReason === "window") {
      windowExhausted = true;
      abortController.abort();
      throw new DOMException(
        "Entry usage window exhausted before step start",
        "AbortError",
      );
    }
    if (spendCap.blockReason === "credit") {
      creditExhausted = true;
      abortController.abort();
      throw new DOMException(
        "Credit balance exhausted before step start",
        "AbortError",
      );
    }

    // Even neutral-credit and admin turns must not spend against a catalog
    // we cannot verify. This admission-only check uses the same rate and model
    // identity validation as the existing post-inference estimator; it never
    // records a debit, changes tariffs, or changes priced-turn output caps.
    if (
      estimateStepCost(
        undefined,
        modelId,
        { inputTokens: estimatedInputTokens, outputTokens: 0 },
        modelCostCatalog,
      ) === undefined
    ) {
      throw new FatalError(
        toSafeChatError(MODEL_PRICING_UNAVAILABLE_NOTICE).message,
      );
    }

    // Rebuild the real `commitAndPush` closure here, inside the step --
    // it was intentionally left out of `agentOptions` (see
    // WorkflowAgentOptions) because functions cannot cross the
    // workflow-to-step serialization boundary. This runs with full
    // Node/DB access since we're already inside a step.
    const stepAutomationId = agentOptions.automationId;
    const githubContext = agentOptions.github;
    const stepReadOnlyGithub = Boolean(githubContext?.readOnly);
    const vercelContext = agentOptions.vercel;
    const controlContext = agentOptions.sandboxControl;
    const { createWorkspaceDemandGate, isVerifiedDemandWorkspace } =
      await import("@/lib/sandbox/workspace-demand-gate");
    const prepareWorkspace = createWorkspaceDemandGate({
      read: async () => {
        const row = await (
          await import("@/lib/db/sessions")
        ).getSessionById(sessionId, { omitCachedDiff: true });
        if (row && row.userId !== userId)
          throw new Error("Unauthorized workspace");
        return row;
      },
      kick: async () => {
        const { kickSandboxProvisioningWorkflow } =
          await import("@/lib/sandbox/provisioning-kick");
        if (abortController.signal.aborted) throw createAbortError();
        // Tool execution is inside this AI SDK model step, not a durable
        // dispatch boundary. Do not enqueue a request we cannot resume yet.
        return kickSandboxProvisioningWorkflow(
          sessionId,
          undefined,
          false,
          () => {
            if (abortController.signal.aborted) throw createAbortError();
          },
        );
      },
      readAdmission: async () =>
        (
          await import("@/lib/db/sandbox-admissions")
        ).getSandboxAdmissionBySessionId({ userId, sessionId }),
      // The DB pointer is not physical evidence. Renew activity only after
      // the exact passive connection and a fresh admission check below.
      touch: async () => {},
      sleep: (ms) => delayAbortable(ms, abortController.signal),
      now: () => Date.now(),
      checkCancelled: () => {
        if (abortController.signal.aborted) throw createAbortError();
      },
      onCapacityBlocked: (error) => {
        workspaceCapacityBlocked = error.message;
      },
      onRetainedWorkspaceBlocked: (error) => {
        workspaceRecoveryBlocked = error.message;
      },
    });
    const materializedByHandle = new Map<string, Promise<boolean>>();
    const beforeWorkspaceCommand = async (
      hooks?: import("@entry-agents/sandbox").SandboxHooks,
      selectedImage?: WorkspaceImageReference,
    ) => {
      if (agentOptions.sandboxFreeOnly)
        throw new Error(
          "Sandbox-free run: workspace commands and provisioning are disabled.",
        );
      const [
        { getSessionById, getSessionsByUserId },
        {
          getSandboxRuntimeHandle,
          resolveFreeTierSandboxReuse,
          isReadOnlyReviewSandbox,
        },
      ] = await Promise.all([
        import("@/lib/db/sessions"),
        import("@/lib/billing/sandbox-limits"),
      ]);
      const assertWorkspaceAliasCompatible = async (
        row: import("@/lib/db/sessions").SessionWithoutCachedDiff | undefined,
      ) => {
        if (!row || row.userId !== userId)
          throw new Error("Unauthorized workspace");
        const handle = getSandboxRuntimeHandle(row.sandboxState);
        if (!handle) return;
        const aliases = (
          await getSessionsByUserId(userId, { includeAllKinds: true })
        ).filter(
          (peer) =>
            peer.id !== row.id &&
            getSandboxRuntimeHandle(peer.sandboxState) === handle,
        );
        if (!aliases.length) return;
        if (
          stepReadOnlyGithub ||
          isReadOnlyReviewSandbox(row) ||
          aliases.some(isReadOnlyReviewSandbox)
        )
          throw new Error(
            "Read-only review cannot use a shared workspace. Start a new isolated review.",
          );
        // Reuse the established entitlement/compatibility policy. Free and
        // Sprint legacy unscoped aliases are intentionally compatible; never
        // invent a new group key or create an alias here. Unsafe mismatches
        // need the existing idle recovery path, not recency-based mutation.
        const [{ getUserBillingState }, { isUserAdmin }] = await Promise.all([
          import("@/lib/billing/credit-ledger"),
          import("@/lib/db/users"),
        ]);
        const [billing, admin] = await Promise.all([
          getUserBillingState(userId),
          isUserAdmin(userId),
        ]);
        const plan = resolveFreeTierSandboxReuse({
          currentSessionId: row.id,
          currentSandboxState: row.sandboxState,
          currentProjectId: row.projectId,
          currentRepoOwner: row.repoOwner,
          currentRepoName: row.repoName,
          currentBranch: row.branch,
          requestedProviderType: row.sandboxState!.type,
          userPlan: billing?.plan,
          isAdmin: admin,
          userSessions: aliases,
        });
        if (plan.mode === "detach-and-provision-fresh")
          throw new Error(
            "This workspace reference is shared with a different checkout. Retry after workspace recovery.",
          );
      };
      const current = await getSessionById(sessionId, { omitCachedDiff: true });
      if (selectedImage) {
        const { canStagePrivateWorkspaceImage } =
          await import("./chat-sandbox-runtime");
        if (
          !(await canStagePrivateWorkspaceImage({ userId, sessionId, chatId }))
        )
          throw new Error(
            "This attachment can only be staged in an isolated standalone cloud workspace. Use a vision-capable model to inspect the image.",
          );
      }
      await assertWorkspaceAliasCompatible(current);
      const result = await prepareWorkspace();
      const admitted = await getSessionById(sessionId, {
        omitCachedDiff: true,
      });
      await assertWorkspaceAliasCompatible(admitted);
      if (abortController.signal.aborted) throw createAbortError();
      const { connectSandbox } = await import("@entry-agents/sandbox");
      if (abortController.signal.aborted) throw createAbortError();
      const handleFor = (state: SandboxState) =>
        state.type === "local" && state.rootDir
          ? `local:${state.rootDir}`
          : getSandboxRuntimeHandle(state);
      const expected = handleFor(result.sandboxState);
      if (
        !admitted ||
        !isVerifiedDemandWorkspace(admitted) ||
        handleFor(admitted.sandboxState) !== expected
      )
        throw new Error(
          "Workspace identity changed; retry from the current workspace.",
        );
      // The explicit demand gate alone does not prove a DB-retained machine
      // physically exists. Obtain only the exact admitted passive connection;
      // tool provisioning owns any paid restore or creation.
      const sandbox = await connectSandbox(result.sandboxState, {
        createIfMissing: false,
        resume: false,
        lightweight: true,
        ...(hooks ? { hooks } : {}),
      });
      const observed = sandbox.getState?.();
      if (
        !expected ||
        !observed ||
        handleFor(observed as SandboxState) !== expected ||
        (result.sandboxState.type === "boxd" &&
          (observed as { machineName?: string }).machineName !==
            result.sandboxState.machineName)
      )
        throw new Error(
          "Workspace identity changed; retry from the current workspace.",
        );
      if (abortController.signal.aborted) throw createAbortError();
      const confirmed = await getSessionById(sessionId, {
        omitCachedDiff: true,
      });
      if (
        !confirmed ||
        confirmed.userId !== userId ||
        !isVerifiedDemandWorkspace(confirmed) ||
        confirmed.lifecycleVersion !== admitted.lifecycleVersion ||
        handleFor(confirmed.sandboxState) !== expected
      )
        throw new Error(
          "Workspace identity changed; retry from the current workspace.",
        );
      if (result.sandboxState.type === "boxd") {
        const { touchVerifiedWorkspaceDemand } =
          await import("@/lib/db/sessions");
        if (abortController.signal.aborted) throw createAbortError();
        if (
          !(await touchVerifiedWorkspaceDemand({
            sessionId,
            userId,
            chatId,
            workflowRunId,
            machineId: result.sandboxState.machineId ?? "",
            machineName: result.sandboxState.machineName ?? "",
            lifecycleVersion: confirmed.lifecycleVersion,
          }))
        )
          throw new Error(
            "Workspace ownership changed; retry from the current workspace.",
          );
      }
      if (abortController.signal.aborted) throw createAbortError();
      resolvedToolSandboxState = result.sandboxState;
      let connectedSandbox = sandbox;
      if (agentOptions.workspaceImages?.length) {
        const refs = agentOptions.workspaceImages;
        if (selectedImage) {
          const key = expected + ":" + selectedImage.path;
          let staging = materializedByHandle.get(key);
          if (!staging) {
            staging = import("./chat-sandbox-runtime")
              .then(({ materializeWorkspaceImagesForChat }) =>
                materializeWorkspaceImagesForChat({
                  userId,
                  sessionId,
                  chatId,
                  workflowRunId,
                  sandboxState: result.sandboxState,
                  sandbox,
                  references: [selectedImage],
                  checkCancelled: () => {
                    if (abortController.signal.aborted)
                      throw createAbortError();
                  },
                }),
              )
              .then((out) => out.staged)
              .catch(() => false);
            materializedByHandle.set(key, staging);
          }
          if (!(await staging))
            throw new Error(
              "The selected private attachment could not be staged. Use a vision-capable model or retry in an isolated standalone workspace.",
            );
        }
        const unstaged: WorkspaceImageReference[] = [];
        for (const ref of refs) {
          const receipt = materializedByHandle.get(expected + ":" + ref.path);
          if (!receipt || !(await receipt)) unstaged.push(ref);
        }
        if (unstaged.length) {
          const { restrictUnstagedWorkspaceImages } =
            await import("./chat-sandbox-runtime");
          connectedSandbox = restrictUnstagedWorkspaceImages(
            sandbox,
            unstaged,
            () =>
              import("./chat-sandbox-runtime").then(
                ({ canStagePrivateWorkspaceImage }) =>
                  canStagePrivateWorkspaceImage({ userId, sessionId, chatId }),
              ),
          );
        }
      }
      if (abortController.signal.aborted) throw createAbortError();
      const latest = await getSessionById(sessionId, { omitCachedDiff: true });
      if (abortController.signal.aborted) throw createAbortError();
      if (
        !latest ||
        latest.userId !== userId ||
        !isVerifiedDemandWorkspace(latest) ||
        latest.lifecycleVersion !== confirmed.lifecycleVersion ||
        handleFor(latest.sandboxState) !== expected
      )
        throw new Error(
          "Workspace identity changed; retry from the current workspace.",
        );
      return { ...result, connectedSandbox };
    };
    const guardedWorkspaceControl = async <T>(
      action: () => Promise<T>,
    ): Promise<T> => {
      if (agentOptions.sandboxFreeOnly)
        throw new Error(
          "Sandbox-free run: workspace commands and provisioning are disabled.",
        );
      await prepareWorkspace.checkRetainedControl();
      if (abortController.signal.aborted) throw createAbortError();
      return action();
    };
    // Image calls are separate billable operations. Only the managed
    // gateway can supply a verified receipt; no environment-key fallback.
    const generationContext = isGatewayImageGenerationEnabled()
      ? await import("@/lib/media/gateway-image-service")
          .then(({ createGatewayImageContext }) =>
            createGatewayImageContext(
              { userId, sessionId, chatId, workflowRunId, messageId },
              {
                enforceCreditBlock,
                maySpend: (micros) => {
                  const cents = Math.ceil(micros / 10_000);
                  return (
                    !abortController.signal.aborted &&
                    (!enforceCreditBlock || remainingBalanceCents >= cents) &&
                    (remainingWindowBudgetCents === null ||
                      remainingWindowBudgetCents >= cents) &&
                    cents <= remainingTurnForMultiplier(1)
                  );
                },
                onSettled: (micros, balanceCents) => {
                  const costUsd = micros / 1_000_000;
                  const cents = Math.ceil(micros / 10_000);
                  imageCostThisStep += costUsd;
                  billedTurnSpendMicros += micros;
                  totalMessageCost = (totalMessageCost ?? 0) + costUsd;
                  if (enforceCreditBlock) {
                    remainingBalanceCents = Math.min(
                      remainingBalanceCents - cents,
                      balanceCents,
                    );
                    creditExhausted ||= remainingBalanceCents <= 0;
                  }
                  if (remainingWindowBudgetCents !== null) {
                    remainingWindowBudgetCents -= cents;
                    windowExhausted ||= remainingWindowBudgetCents <= 0;
                  }
                  turnSpendCapped ||= turnCostExhausted();
                },
              },
            ),
          )
          .catch(() => undefined)
      : undefined;
    const fullAgentOptions: OpenAgentCallOptions = {
      ...restAgentOptions,
      // For resumed pre-upgrade turns, fill missing metadata from the locally
      // cached catalog; existing turns retain their chosen wire protocol.
      model:
        typeof restAgentOptions.model === "object" &&
        restAgentOptions.model?.gatewayProtocols !== undefined
          ? restAgentOptions.model
          : attachLiveModelContextWindow(
              restAgentOptions.model,
              modelCostCatalog,
            ),
      ...(restAgentOptions.subagentModel
        ? {
            subagentModel:
              typeof restAgentOptions.subagentModel === "object" &&
              restAgentOptions.subagentModel.gatewayProtocols !== undefined
                ? restAgentOptions.subagentModel
                : attachLiveModelContextWindow(
                    restAgentOptions.subagentModel,
                    modelCostCatalog,
                  ),
          }
        : {}),
      ...(restAgentOptions.teamRoleModels
        ? {
            teamModelRoutes: Object.fromEntries(
              modelCostCatalog
                .filter((model) =>
                  Object.values(restAgentOptions.teamRoleModels ?? {}).includes(
                    model.id,
                  ),
                )
                .map((model) => [
                  model.id,
                  { protocols: model.protocols, ownedBy: model.owned_by },
                ]),
            ),
          }
        : {}),
      permissionMode: preflight.permissionMode,
      teamId: chatId,
      billingGuard: subagentBudgetGuard,
      ...(stepAutomationId
        ? {
            automationMemory: {
              get: async (key: string) => {
                const { getAutomationMemoryEntry } =
                  await import("@/lib/db/automations");
                const row = await getAutomationMemoryEntry(
                  stepAutomationId,
                  key,
                );
                return row?.valueJson;
              },
              set: async (key: string, value: unknown) => {
                const { setAutomationMemoryEntry } =
                  await import("@/lib/db/automations");
                await setAutomationMemoryEntry(stepAutomationId, key, value);
              },
              delete: async (key: string) => {
                const { deleteAutomationMemoryEntry } =
                  await import("@/lib/db/automations");
                await deleteAutomationMemoryEntry(stepAutomationId, key);
              },
              listKeys: async () => {
                const { listAutomationMemoryKeys } =
                  await import("@/lib/db/automations");
                const rows = await listAutomationMemoryKeys(stepAutomationId);
                return rows.map((r) => ({
                  key: r.key,
                  updatedAt: r.updatedAt.toISOString(),
                }));
              },
            },
          }
        : {}),
      github: githubContext
        ? {
            hasRepo: githubContext.hasRepo,
            repoOwner: githubContext.repoOwner,
            repoName: githubContext.repoName,
            readOnly: stepReadOnlyGithub,
            commitAndPush: async (input) => {
              if (stepReadOnlyGithub || agentOptions.sandboxFreeOnly) {
                return {
                  committed: false,
                  pushed: false,
                  error:
                    "Read-only PR review mode: commits and pushes are blocked until the user starts a fix.",
                };
              }
              if (
                !githubContext.hasRepo ||
                !githubContext.repoOwner ||
                !githubContext.repoName
              ) {
                return {
                  committed: false,
                  pushed: false,
                  error:
                    "No GitHub repository is connected to this session yet.",
                };
              }
              const commitMessage = input.commitTitle
                ? input.commitBody
                  ? `${input.commitTitle}\n\n${input.commitBody}`
                  : input.commitTitle
                : undefined;
              const sandbox = await resolveCurrentSandboxContext(
                agentOptions,
                beforeWorkspaceCommand,
              );
              return performAgentCommitAndPush({
                sandboxState: sandbox.state,
                userId,
                sessionId,
                sessionTitle,
                repoOwner: githubContext.repoOwner,
                repoName: githubContext.repoName,
                ...(commitMessage ? { commitMessage } : {}),
              });
            },
            createPullRequest: async (input) => {
              if (stepReadOnlyGithub || agentOptions.sandboxFreeOnly) {
                return {
                  success: false,
                  error:
                    "This run cannot create a pull request. Start a separate fix chat.",
                };
              }
              if (
                !githubContext.hasRepo ||
                !githubContext.repoOwner ||
                !githubContext.repoName
              ) {
                return {
                  success: false,
                  error:
                    "No GitHub repository is connected to this session yet.",
                };
              }
              const sandbox = await resolveCurrentSandboxContext(
                agentOptions,
                beforeWorkspaceCommand,
              );
              return performAgentCreatePullRequest({
                sandboxState: sandbox.state,
                userId,
                sessionId,
                sessionTitle,
                repoOwner: githubContext.repoOwner,
                repoName: githubContext.repoName,
                ...(input.title ? { title: input.title } : {}),
                ...(input.body ? { body: input.body } : {}),
                ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
                ...(input.draft !== undefined ? { draft: input.draft } : {}),
                ...(input.autoSummarize !== undefined
                  ? { autoSummarize: input.autoSummarize }
                  : {}),
              });
            },
            request: async (input) => {
              if (stepReadOnlyGithub) {
                return {
                  success: false,
                  error:
                    "Read-only PR review mode: use scoped GitHub read tools.",
                };
              }
              // Absolute API paths need no repository at all -- that is
              // what makes github_api usable account-wide. Repo-relative
              // paths still expand against the connected repo, and fall
              // through to the tool's own error when there isn't one.
              if (
                !input.path.startsWith("/") &&
                (!githubContext.repoOwner || !githubContext.repoName)
              ) {
                return {
                  success: false,
                  error:
                    "No repository is connected to this session, and this path is repo-relative. Use an absolute path (e.g. '/user', '/repos/{owner}/{repo}/pulls') to act on the user's GitHub account directly.",
                };
              }
              return performAgentGithubApiRequest({
                userId,
                ...(githubContext.repoOwner && githubContext.repoName
                  ? {
                      repoOwner: githubContext.repoOwner,
                      repoName: githubContext.repoName,
                    }
                  : {}),
                method: input.method,
                path: input.path,
                // `params` is optional in the tool schema, and the model
                // legitimately omits it for calls that need no params.
                // Passing that undefined straight into a step is fatal:
                // the Workflow SDK cannot serialize an undefined step
                // argument, so the run dies with "Serialization failed /
                // context step arguments / problematicValue undefined"
                // (a non-retryable USER_ERROR that fails every run).
                params: input.params ?? {},
              });
            },
            cli: async (input): Promise<GithubRawCliResult> => {
              if (stepReadOnlyGithub || agentOptions.sandboxFreeOnly) {
                return {
                  success: false,
                  error:
                    "This run cannot use the GitHub CLI. Use read-only GitHub tools.",
                };
              }
              const sandbox = await resolveCurrentSandboxContext(
                agentOptions,
                beforeWorkspaceCommand,
              );
              return performAgentGithubCli(
                withoutUndefined({
                  userId,
                  sandboxState: sandbox.state,
                  workingDirectory: sandbox.workingDirectory,
                  ...(githubContext.repoOwner
                    ? { repoOwner: githubContext.repoOwner }
                    : {}),
                  ...(githubContext.repoName
                    ? { repoName: githubContext.repoName }
                    : {}),
                  args: input.args,
                }),
              );
            },
            getReadToken: async (
              signal?: AbortSignal,
            ): Promise<string | null> => {
              // Unattended review must not inherit the user's account-wide
              // OAuth token; resolve a repository-scoped installation token.
              if (!stepReadOnlyGithub) {
                const { getUserGitHubToken } =
                  await import("@/lib/github/token");
                const oauthToken = await getUserGitHubToken(userId).catch(
                  () => null,
                );
                if (oauthToken) return oauthToken;
              }
              if (signal?.aborted) return null;
              if (githubContext.repoOwner && githubContext.repoName) {
                const { verifyRepoAccess } =
                  await import("@/lib/github/access");
                const { mintInstallationToken } =
                  await import("@/lib/github/app");
                const access = stepReadOnlyGithub
                  ? await import("@/lib/github/review-repo-access")
                      .then(({ verifyReviewRepoAccess }) =>
                        verifyReviewRepoAccess(
                          {
                            userId,
                            repoOwner: githubContext.repoOwner!,
                            repoName: githubContext.repoName!,
                          },
                          signal,
                        ),
                      )
                      .catch(() => null)
                  : await verifyRepoAccess({
                      userId,
                      owner: githubContext.repoOwner,
                      repo: githubContext.repoName,
                    })
                      .then((result) => (result.ok ? result : null))
                      .catch(() => null);
                if (access && !signal?.aborted) {
                  const scoped = await mintInstallationToken({
                    installationId: access.installationId,
                    repositoryIds: [access.repositoryId],
                    ...(signal ? { signal } : {}),
                    permissions: {
                      contents: "read",
                      pull_requests: "read",
                      issues: "read",
                    },
                  }).catch(() => null);
                  if (scoped?.token && !signal?.aborted) return scoped.token;
                  if (scoped?.token) {
                    // A minted token returned after deadline is not usable.
                    // Revocation gets its own bounded signal for cleanup.
                    const { revokeInstallationToken } =
                      await import("@/lib/github/app");
                    await revokeInstallationToken(
                      scoped.token,
                      AbortSignal.timeout(10_000),
                    ).catch(() => {});
                  }
                }
              }
              return null;
            },
            getGitToken: async (): Promise<string | null> => {
              if (stepReadOnlyGithub) {
                return null;
              }
              const { getUserGitHubToken } = await import("@/lib/github/token");
              const oauthToken = await getUserGitHubToken(userId).catch(
                () => null,
              );
              if (oauthToken) {
                return oauthToken;
              }
              if (githubContext.repoOwner && githubContext.repoName) {
                const { verifyRepoAccess } =
                  await import("@/lib/github/access");
                const { mintInstallationToken } =
                  await import("@/lib/github/app");
                const access = await verifyRepoAccess({
                  userId,
                  owner: githubContext.repoOwner,
                  repo: githubContext.repoName,
                }).catch(() => ({ ok: false as const }));
                if (access.ok) {
                  const scoped = await mintInstallationToken({
                    installationId: access.installationId,
                    repositoryIds: [access.repositoryId],
                    permissions: { contents: "write" },
                  }).catch(() => null);
                  if (scoped?.token) {
                    return scoped.token;
                  }
                }
              }
              return null;
            },
          }
        : undefined,
      vercel: vercelContext
        ? {
            connected: vercelContext.connected,
            run: async (input) => {
              if (!vercelContext.connected) {
                return {
                  success: false,
                  error:
                    "No usable Vercel access token. Connect or reconnect Vercel in Settings → Accounts. Repeated retries will not repair credentials; continue the rest of the task without Vercel.",
                };
              }
              return performAgentVercelCli({
                userId,
                resolveWorkspace: () =>
                  resolveCurrentSandboxContext(
                    agentOptions,
                    beforeWorkspaceCommand,
                  ),
                repoOwner: githubContext?.repoOwner,
                repoName: githubContext?.repoName,
                args: input.args,
              });
            },
            request: async (input): Promise<VercelApiResult> => {
              if (!vercelContext.connected) {
                return {
                  success: false,
                  error:
                    "No usable Vercel access token. Connect or reconnect Vercel in Settings → Accounts. Repeated retries will not repair credentials; continue the rest of the task without Vercel.",
                };
              }
              return performAgentVercelApiRequest({
                userId,
                method: input.method,
                path: input.path,
                // Same reason as performAgentGithubApiRequest above:
                // `params` is optional in VercelApiRequestInput, and an
                // omitted value must not cross the step boundary as
                // undefined or the SDK's serializer fails the run.
                params: input.params ?? {},
              });
            },
          }
        : undefined,
      // Rebuilt here for exactly the same reason as commitAndPush and
      // vercel.run above: `agentOptions.sandboxControl` crosses the
      // workflow -> step boundary as a STEP ARGUMENT and may therefore
      // only carry plain data (a session id). The seven real closures are
      // reconstructed inside this step, where full Node/DB access exists
      // and nothing further is serialized.
      sandboxControl: controlContext
        ? {
            status: () =>
              guardedWorkspaceControl(() =>
                getSandboxStatusStep(controlContext.sessionId),
              ),
            provision: () =>
              guardedWorkspaceControl(() =>
                provisionSandboxStep(controlContext.sessionId),
              ),
            reconnect: () =>
              guardedWorkspaceControl(() =>
                reconnectSandboxStep(controlContext.sessionId),
              ),
            snapshot: () =>
              guardedWorkspaceControl(() =>
                snapshotSandboxStep(controlContext.sessionId),
              ),
            delete: () =>
              guardedWorkspaceControl(() =>
                deleteSandboxStep(controlContext.sessionId),
              ),
            serve: (opts) =>
              guardedWorkspaceControl(() =>
                serveSandboxStep({
                  sessionId: controlContext.sessionId,
                  port: opts?.port ?? null,
                }),
              ),
            stop_serve: (opts) =>
              guardedWorkspaceControl(() =>
                stopServeSandboxStep({
                  sessionId: controlContext.sessionId,
                  port: opts?.port ?? null,
                }),
              ),
            ps: () =>
              guardedWorkspaceControl(() =>
                listSandboxProcessesStep(controlContext.sessionId),
              ),
            kill_process: (opts) =>
              guardedWorkspaceControl(() =>
                killSandboxProcessStep({
                  sessionId: controlContext.sessionId,
                  processNameOrPid: opts?.processNameOrPid ?? null,
                  port: opts?.port ?? null,
                }),
              ),
            env_get: (opts) =>
              guardedWorkspaceControl(() =>
                getSandboxEnvStep({
                  sessionId: controlContext.sessionId,
                  key: opts?.key ?? null,
                }),
              ),
            env_set: (opts) =>
              guardedWorkspaceControl(() =>
                setSandboxEnvStep({
                  sessionId: controlContext.sessionId,
                  key: opts.key,
                  value: opts.value,
                }),
              ),
            checkpoint_create: (opts) =>
              guardedWorkspaceControl(() =>
                createSandboxCheckpointStep({
                  sessionId: controlContext.sessionId,
                  name: opts?.name ?? null,
                }),
              ),
            checkpoint_list: () =>
              guardedWorkspaceControl(() =>
                listSandboxCheckpointsStep(controlContext.sessionId),
              ),
            checkpoint_restore: (opts) =>
              guardedWorkspaceControl(() =>
                restoreSandboxCheckpointStep({
                  sessionId: controlContext.sessionId,
                  name: opts.name,
                }),
              ),
            checkpoint_delete: (opts) =>
              guardedWorkspaceControl(() =>
                deleteSandboxCheckpointStep({
                  sessionId: controlContext.sessionId,
                  name: opts.name,
                }),
              ),
            logs: (opts) =>
              guardedWorkspaceControl(() =>
                getSandboxLogsStep({
                  sessionId: controlContext.sessionId,
                  maxChars: opts?.maxChars ?? null,
                }),
              ),
          }
        : undefined,
      generateImage: isGatewayImageMigrationRequested()
        ? generationContext
        : isImageGenerationConfigured()
          ? {
              generate: (params) =>
                import("@/lib/media/legacy-image-context").then(
                  ({ legacyImageContext }) =>
                    legacyImageContext(userId).generate(params),
                ),
            }
          : undefined,
      // Rebuilt here for the same reason as commitAndPush above --
      // functions can't cross the workflow-step boundary. Lets the
      // sandbox-lifecycle workflow (a different process, running near
      // this session's hard duration cap) find and kill whatever bash
      // command is running right now before migrating to a fresh
      // sandbox. See SandboxLifecycleHooksContext + lib/sandbox/migration.ts.
      sandboxLifecycleHooks: {
        beforeCommand: beforeWorkspaceCommand,
        onCommandStart: async (info) => {
          const { recordOwnedActiveSandboxCommand } =
            await import("@/lib/db/sessions");
          try {
            const recorded = await recordOwnedActiveSandboxCommand({
              sessionId,
              userId,
              chatId,
              workflowRunId,
              command: info,
            });
            if (!recorded) {
              console.warn(
                `[sandbox-lifecycle] Active command record not replaced for session ${sessionId}; ownership or workspace marker changed.`,
              );
            }
          } catch (error) {
            console.warn(
              `[sandbox-lifecycle] Failed to persist active command for session ${sessionId}:`,
              error,
            );
          }
        },
        onCommandEnd: async (cmdId) => {
          const { clearOwnedActiveSandboxCommand } =
            await import("@/lib/db/sessions");
          try {
            // Exact atomic compare-and-clear; a late callback must never
            // erase a newer command or a manual/backup writer marker.
            await clearOwnedActiveSandboxCommand({
              sessionId,
              userId,
              workflowRunId,
              cmdId,
              touchActivity: true,
            });
          } catch (error) {
            console.warn(
              `[sandbox-lifecycle] Failed to clear active command for session ${sessionId}:`,
              error,
            );
          }
        },
        refreshSandboxState: async () => {
          const { getSessionById } = await import("@/lib/db/sessions");
          const current = await getSessionById(sessionId);
          return current && isVerifiedDemandWorkspace(current)
            ? current.sandboxState
            : null;
        },
      },
      inboxHooks: {
        checkInbox: async ({ markAsRead = true } = {}) => {
          const { listInboxMessages, markInboxMessagesRead } =
            await import("@/lib/db/inbox");
          const rows = await listInboxMessages(chatId);
          const unreadIds = rows
            .filter((r) => r.status === "unread")
            .map((r) => r.id);
          let newlyReadCount = 0;
          if (markAsRead && unreadIds.length > 0) {
            newlyReadCount = await markInboxMessagesRead(chatId, unreadIds);
          }
          return {
            unreadCount: unreadIds.length,
            totalCount: rows.length,
            newlyReadCount,
            messages: rows.map((row, idx) => ({
              id: row.id,
              sequence: idx + 1,
              content: row.content,
              status: row.status,
              isNew: row.status === "unread",
              createdAt: row.createdAt.toISOString(),
              readAt: row.readAt ? row.readAt.toISOString() : null,
            })),
          };
        },
      },
    };

    // Kick off independent DB fetches in parallel at the start of runAgentStep
    // so secrets, integration access, and enabled plugins overlap instead of
    // paying 3 sequential DB round-trips on every single tool call.
    const reviewPrompt =
      agentOptions.unattendedPromptMode === "pr_review" ||
      agentOptions.unattendedPromptMode === "github_mention" ||
      agentOptions.unattendedPromptMode === "review_followup" ||
      stepReadOnlyGithub;
    const skipExternalToolSetup = reviewPrompt || agentOptions.managedFinalStep;
    const integrationAccessPromise = skipExternalToolSetup
      ? Promise.resolve({ allowed: false })
      : import("@/lib/billing/integration-access-server")
          .then((m) => m.getUserExternalIntegrationAccess(userId))
          .catch(() => ({ allowed: true }));
    const enabledPluginsPromise = skipExternalToolSetup
      ? Promise.resolve([])
      : import("@/lib/db/plugins")
          .then((m) => m.getEnabledPluginsForExecution(userId))
          .catch(() => []);

    let runtimeSecrets: {
      secretCatalog: NonNullable<OpenAgentCallOptions["secretCatalog"]>;
      secrets: NonNullable<OpenAgentCallOptions["secrets"]>;
    } = {
      secretCatalog: [],
      secrets: [],
    };
    try {
      const [agentPkg, secretsDb] = await Promise.all([
        import("@entry-agents/agent"),
        import("@/lib/db/secrets"),
      ]);
      if (!reviewPrompt) {
        runtimeSecrets =
          await secretsDb.getDecryptedUserSecretsForExecution(userId);
      }
      if (typeof agentPkg.createSecretRedactor === "function") {
        stepSecretRedactor = agentPkg.createSecretRedactor(
          runtimeSecrets.secrets,
        );
      }
      if (runtimeSecrets.secretCatalog.length > 0) {
        fullAgentOptions.secretCatalog = runtimeSecrets.secretCatalog;
      }
      if (runtimeSecrets.secrets.length > 0) {
        fullAgentOptions.secrets = runtimeSecrets.secrets;
        fullAgentOptions.onSecretUsed = trackSecretUsed;
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!msg.includes("POSTGRES_URL environment variable is required")) {
        console.warn(
          `[workflow] Failed to load user secrets for user ${userId}, continuing without them:`,
          error,
        );
      }
    }

    phaseClock.mark("integration_setup");
    const integrationAccess = await integrationAccessPromise;

    // Self-serve MCP servers this user has configured (see
    // lib/db/mcp-servers.ts + packages/agent/tools/mcp.ts). Resolved
    // fresh every step -- there's no long-lived process to pool the
    // connections across steps anyway (this "use step" function can
    // resume on a different worker between steps), same reasoning as
    // why DB connections aren't cached across steps in this file.
    // Deliberately never blocks/fails the turn: a broken server is
    // logged and skipped, not surfaced as a step error.
    // Start Composio meta-tools concurrently with MCP/integration setup so
    // external Composio API handshakes overlap with MCP server discovery.
    const composioRuntimePromise = integrationAccess.allowed
      ? import("@/lib/composio/client")
          .then(({ createComposioAgentMetaTools }) =>
            createComposioAgentMetaTools({
              userId,
              chatId,
              sessionId,
            }),
          )
          .catch((error) => {
            const msg = error instanceof Error ? error.message : String(error);
            if (
              !msg.includes("POSTGRES_URL environment variable is required")
            ) {
              console.warn(
                `[workflow] Failed to resolve Composio meta tools for user ${userId}, continuing without them:`,
                error,
              );
            }
            return null;
          })
      : Promise.resolve(null);

    if (integrationAccess.allowed) {
      try {
        const [
          { getEnabledMcpServersForRequest, recordMcpServerConnectionResult },
          { getIntegrationProvider },
          { prepareMcpServersForExecution },
        ] = await Promise.all([
          import("@/lib/db/mcp-servers"),
          import("@/lib/integrations/registry"),
          import("@/lib/mcp/resolve-server-config"),
        ]);
        const integrationProvider = getIntegrationProvider();
        const [rawEnabledServers, integrationMcp, connectedToolkits] =
          await Promise.all([
            getEnabledMcpServersForRequest(userId),
            integrationProvider.getMcpConfig(userId).catch((err) => {
              const msg = err instanceof Error ? err.message : String(err);
              if (
                !msg.includes("POSTGRES_URL environment variable is required")
              ) {
                console.warn(
                  `[workflow] Failed to resolve integration MCP config for user ${userId}:`,
                  err,
                );
              }
              return null;
            }),
            integrationProvider
              .listToolkits(userId, undefined, {
                category: "connected",
                limit: 120,
              })
              .then((res) =>
                res.items
                  .filter((item) => item.connected)
                  .map((item) => item.slug),
              )
              .catch(() => [] as string[]),
          ]);
        const { resolvedServers: enabledServers, failures: prepFailures } =
          await prepareMcpServersForExecution(
            agentOptions.sandboxFreeOnly
              ? rawEnabledServers.filter(
                  (server) => server.transport !== "stdio",
                )
              : rawEnabledServers,
            runtimeSecrets.secrets,
            trackSecretUsed,
          );

        if (prepFailures.length > 0) {
          console.warn(
            `[workflow] Dropping ${prepFailures.length} MCP server(s) for user ${userId} during pre-connect template/SSRF validation.`,
          );
          await Promise.all(
            prepFailures
              .filter((failure) => Boolean(failure.id))
              .map((failure) =>
                recordMcpServerConnectionResult(
                  failure.id as string,
                  failure.error,
                  undefined,
                  rawEnabledServers.find((server) => server.id === failure.id)
                    ?.configUpdatedAt,
                ).catch(() => {}),
              ),
          );
        }

        const integrationServer = integrationMcp
          ? {
              id: integrationProvider.id,
              name: integrationProvider.id,
              url: integrationMcp.url,
              headers: integrationMcp.headers,
              transport: "http" as const,
            }
          : null;
        if (integrationServer) {
          fullAgentOptions.mcpMetadata = {
            composioConnectedToolkits: connectedToolkits,
            connectedIntegrations: connectedToolkits,
          };
        }
        const combinedServers = integrationServer
          ? [...enabledServers, integrationServer]
          : enabledServers;
        if (combinedServers.length > 0) {
          // HTTP/SSE connection discovery remains unchanged. Stdio discovery
          // starts a workspace process, so expose explicit lazy tools instead
          // of touching any VM at model-step setup (even DB-active retentions).
          const connectServers = combinedServers.filter(
            (server) => server.transport !== "stdio",
          );
          const stdioServers = combinedServers.filter(
            (server) => server.transport === "stdio",
          );
          const { createMcpToolSet: loadMcpToolSet } =
            await import("@entry-agents/agent");
          if (connectServers.length)
            mcpToolSet = await loadMcpToolSet(
              connectServers,
              stepSecretRedactor ? { secretRedactor: stepSecretRedactor } : {},
            );
          else mcpToolSet = undefined;
          if (stdioServers.length && !agentOptions.sandboxFreeOnly) {
            const { createLazyStdioTools } =
              await import("@/lib/mcp/lazy-stdio-tools");
            lazyStdioTools = createLazyStdioTools({
              servers: stdioServers,
              redact: (value) => stepSecretRedactor?.redact(value) ?? value,
              connect: async (server) => {
                const { connectedSandbox } = await beforeWorkspaceCommand({
                  onCommandStart:
                    fullAgentOptions.sandboxLifecycleHooks?.onCommandStart,
                  onCommandEnd:
                    fullAgentOptions.sandboxLifecycleHooks?.onCommandEnd,
                });
                const result = await loadMcpToolSet([server], {
                  sandbox: connectedSandbox,
                  ...(stepSecretRedactor
                    ? { secretRedactor: stepSecretRedactor }
                    : {}),
                });
                const match = rawEnabledServers.find(
                  (config) => config.name === server.name,
                );
                if (match) {
                  const failure = result.failures[0];
                  const { shouldRecordMcpConnectionSuccess } =
                    await import("@/lib/mcp/connection-cooldown");
                  if (
                    failure ||
                    shouldRecordMcpConnectionSuccess(
                      stepNumber,
                      match.lastConnectionError,
                    )
                  )
                    await recordMcpServerConnectionResult(
                      match.id,
                      failure?.error ?? null,
                      result.toolsByServer?.[server.name]?.map((item) => ({
                        name: item.name,
                        ...(item.description
                          ? { description: item.description }
                          : {}),
                      })),
                      match.configUpdatedAt,
                    ).catch(() => {});
                }
                return result;
              },
            });
          }

          if (mcpToolSet && mcpToolSet.failures.length > 0) {
            console.warn(
              `[workflow] ${mcpToolSet.failures.length} MCP server(s) failed to connect for user ${userId}:`,
              mcpToolSet.failures,
            );
            await Promise.all(
              mcpToolSet.failures.map(async (failure) => {
                const server = rawEnabledServers.find(
                  (s) => s.name === failure.name,
                );
                if (server) {
                  await recordMcpServerConnectionResult(
                    server.id,
                    failure.error,
                    undefined,
                    server.configUpdatedAt,
                  ).catch(() => {});
                }
              }),
            );
          }
          if (mcpToolSet?.toolsByServer) {
            const { shouldRecordMcpConnectionSuccess } =
              await import("@/lib/mcp/connection-cooldown");
            await Promise.all(
              Object.entries(mcpToolSet.toolsByServer).map(
                async ([serverName, discovered]: [
                  string,
                  McpDiscoveredTool[],
                ]) => {
                  const match = rawEnabledServers.find(
                    (s) => s.name === serverName,
                  );
                  if (
                    match &&
                    shouldRecordMcpConnectionSuccess(
                      stepNumber,
                      match.lastConnectionError,
                    )
                  ) {
                    await recordMcpServerConnectionResult(
                      match.id,
                      null,
                      discovered.map((t) => ({
                        name: t.name,
                        ...(t.description
                          ? { description: t.description }
                          : {}),
                      })),
                      match.configUpdatedAt,
                    ).catch(() => {});
                  }
                },
              ),
            );
          }
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (!msg.includes("POSTGRES_URL environment variable is required")) {
          console.warn(
            `[workflow] Failed to resolve MCP servers for user ${userId}, continuing without them:`,
            error,
          );
        }
      }
    }
    let composioMetaTools: import("ai").ToolSet = {};
    const composioRuntime = await composioRuntimePromise;
    if (composioRuntime) {
      composioMetaTools = composioRuntime.tools;
      if (composioRuntime.connectedToolkits.length > 0) {
        const prevConnected =
          fullAgentOptions.mcpMetadata?.composioConnectedToolkits ?? [];
        const mergedConnected = Array.from(
          new Set([...prevConnected, ...composioRuntime.connectedToolkits]),
        );
        fullAgentOptions.mcpMetadata = {
          composioConnectedToolkits: mergedConnected,
          connectedIntegrations: mergedConnected,
        };
      }
    }

    let imageStageTools: import("ai").ToolSet = {};
    if (
      agentOptions.workspaceImages?.length &&
      !agentOptions.sandboxFreeOnly &&
      !stepReadOnlyGithub
    ) {
      const [{ tool }, { z }] = await Promise.all([
        import("ai"),
        import("zod"),
      ]);
      imageStageTools = {
        workspace_image_stage: tool({
          description:
            "Stage one exact private attachment reference from this chat into an isolated workspace only when the task needs its file bytes. Use the reference printed in the chat. Do not stage unrelated attachments merely to inspect the conversation.",
          inputSchema: z.object({ path: z.string().min(1).max(256) }),
          needsApproval: (_input, context) =>
            ((
              context.experimental_context as
                | { permissionMode?: string }
                | undefined
            )?.permissionMode ?? "ask") === "ask",
          execute: async ({ path }) => {
            const reference = agentOptions.workspaceImages?.find(
              (ref) => ref.path === path,
            );
            if (!reference)
              throw new Error("Unknown attachment reference in this chat.");
            await beforeWorkspaceCommand(undefined, reference);
            return { path: reference.path, staged: true };
          },
        }),
      };
    }
    const mergedExtraTools: import("ai").ToolSet = {
      ...mcpToolSet?.tools,
      ...lazyStdioTools,
      ...composioMetaTools,
      ...imageStageTools,
    };
    if (Object.keys(mergedExtraTools).length > 0) {
      fullAgentOptions.extraTools = mergedExtraTools;
    }

    const latestUserMsgForCommand = [...originalMessages]
      .toReversed()
      .find((m) => m.role === "user");
    const latestUserText = latestUserMsgForCommand
      ? extractPlainText(latestUserMsgForCommand.parts).trim()
      : "";

    // Built-in /team, /team-plan, @team, and specialist (/architect, @architect, etc.)
    // command routing — works out of the box regardless of user plugin toggles.
    const teamOrSpecialistMatch = latestUserText.match(
      /^[/|@](team|team-plan|architect|explorer|executor|design|reviewer)\b(?:\s+([\s\S]*))?$/i,
    );
    const inlineSpecialistTags = [
      ...new Set(
        Array.from(
          latestUserText.matchAll(
            /(?:^|\s)@(team|architect|explorer|executor|design|reviewer)\b/gi,
          ),
          (m) => m[1]?.toLowerCase(),
        ).filter((role): role is string => typeof role === "string"),
      ),
    ];

    const turnDirectives: string[] = [];

    if (!agentOptions.unattendedPromptMode && teamOrSpecialistMatch?.[1]) {
      const target = teamOrSpecialistMatch[1].toLowerCase();
      const args = teamOrSpecialistMatch[2]?.trim();
      const builtInDirective =
        target === "team" || target === "team-plan"
          ? [
              `## Active Multi-Agent Team Mode (/${target})`,
              "Execute this request as a wave-coordinated Multi-Agent Team streaming live in the main chat:",
              '1. **Wave 0 (Plan, File Ownership & Contracts)**: Call `team_board` (`action: "plan_tasks"`) with dependency-ordered `tasks` (`id`, `title`, `assignedRole`, `dependsOn`, and non-overlapping `files` claims). Park out-of-scope or deferred work with status `"parked"` so downstream waves settle without burning tokens, and post interface contracts (`action: "post"`, `kind: "contract"`, `targetRole`).',
              "2. **Wave 1..N (Isolated Worktrees & Directed Teammate Comms)**: Dispatch specialist teammates (`architect`, `explorer`, `executor`, `design`, `reviewer`) via `task` in parallel waves once their `dependsOn` prerequisites settle. Write-capable teammates (`executor`, `design`) operate in isolated `team/<role>-<shortId>` git worktrees when inside a repo. Instruct every teammate to read `team_board` first and post `@authorRole -> @targetRole` messages (`finding`, `debate`, `challenge`, `handoff`) with explicit `@role` mentions back to `team_board` before finishing.",
              "3. **Final Adversarial Verification Wave**: Close multi-file changes with a dedicated `reviewer` audit that posts `challenge` or `verification` evidence on `team_board`, and update every finished task to `completed` with concrete `verification` proof (and `worktreeBranch` when isolated).",
              args ? `User request:\n${args}` : undefined,
            ]
              .filter(Boolean)
              .join("\n")
          : [
              `## Direct Specialist Invocation (@${target})`,
              `Immediately dispatch the \`${target}\` subagent via \`task\` as your FIRST tool call to handle this request, and record key findings, challenges, or handoffs on \`team_board\`.`,
              args ? `User request:\n${args}` : undefined,
            ]
              .filter(Boolean)
              .join("\n");

      turnDirectives.push(builtInDirective);
    } else if (
      !agentOptions.unattendedPromptMode &&
      inlineSpecialistTags.length > 0
    ) {
      const tagDirective = inlineSpecialistTags.includes("team")
        ? '## Tagged Multi-Agent Team (@team)\nThe user tagged `@team` in their message. Coordinate specialist teammates (`architect`, `explorer`, `executor`, `design`, `reviewer`) across dependency waves: define Wave 0 `plan_tasks` (with non-overlapping `files` claims and `"parked"` deferral for skipped scope) and `contract` entries, run write-capable roles in `team/<role>-<shortId>` isolated worktrees via `task`, exchange `@authorRole -> @targetRole` `debate`/`challenge`/`handoff` notes, and close with a `reviewer` `verification` pass on `team_board`.'
        : `## Tagged Specialist Subagents (${inlineSpecialistTags.map((r) => `@${r}`).join(", ")})\nThe user explicitly tagged ${inlineSpecialistTags.map((r) => `\`@${r}\``).join(", ")}. Dispatch ${inlineSpecialistTags.length === 1 ? "that specialist subagent" : "those specialist subagents"} via \`task\` and coordinate their findings/handoffs on \`team_board\`.`;

      turnDirectives.push(tagDirective);
    }

    // Enabled Entry plugins (built-in toggles + custom JSON manifest plugins).
    // Loaded inside runAgentStep ("use step") via dynamic import so database/crypto
    // modules never enter the Workflow SDK's restricted "use workflow" bundle.
    try {
      const enabledPlugins = await enabledPluginsPromise;
      if (enabledPlugins.length > 0) {
        fullAgentOptions.plugins = enabledPlugins;

        const slashMatch = latestUserText.match(
          /^\/([a-z0-9][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i,
        );
        if (
          !agentOptions.unattendedPromptMode &&
          slashMatch?.[1] &&
          !teamOrSpecialistMatch
        ) {
          const cmdName = slashMatch[1].toLowerCase();
          const cmdArgs = slashMatch[2]?.trim();
          for (const plugin of enabledPlugins) {
            const matchedCmd = plugin.manifest.slashCommands.find(
              (c) => c.name.toLowerCase() === cmdName,
            );
            if (matchedCmd) {
              const targetNote = matchedCmd.targetAgent
                ? `\nPreferred subagent role: \`${matchedCmd.targetAgent}\`.`
                : "";
              const commandInstruction = [
                `## Active Plugin Command (/${matchedCmd.name} — ${plugin.name})`,
                matchedCmd.promptTemplate + targetNote,
                cmdArgs ? `User arguments:\n${cmdArgs}` : undefined,
              ]
                .filter(Boolean)
                .join("\n\n");
              turnDirectives.push(commandInstruction);
              break;
            }
          }
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!msg.includes("POSTGRES_URL environment variable is required")) {
        console.warn(
          `[workflow] Failed to resolve Entry plugins for user ${userId}, continuing without them:`,
          error,
        );
      }
    }

    // COMPACT TELEMETRY SCOPE (moved inside this "use step" function
    // 2026-09-17): every auto-compaction firing inside this step (main
    // model or a subagent it launches) reports through this sink into
    // the compaction_events analytics table. This wrapping used to live
    // in the workflow function body around the runAgentStep call, but
    // the Workflow SDK's restricted "use workflow" bundle rejects the
    // module graphs the sink's imports pull in from workflow scope
    // (node:async_hooks from the agent package, postgres/nanoid from
    // lib/db/compaction -- and transitively the whole agent package).
    // Dynamic imports + wrapping the stream consumption here keeps
    // every emitCompactionEvent firing inside the sink while staying
    // step-scoped. Scoped per STEP, not per turn, so a workflow
    // suspend/resume between steps can never lose the AsyncLocalStorage
    // context. Fire-and-forget inside the sink -- telemetry can never
    // break the model step (see compaction-telemetry.ts).
    const { runWithCompactionSink } = await import("@entry-agents/agent");
    const { recordCompactionEvent } = await import("@/lib/db/compaction");

    const result = await runWithCompactionSink(
      (event) =>
        recordCompactionEvent(event, {
          userId,
          chatId,
          sessionId,
        }),
      async () => {
        const stepModelCost = modelCostCatalog.find(
          (m) => m.id === modelId,
        )?.cost;
        // Match preflight: absent eligible provider usage means no assumed
        // cache discount, including the first step, model swap or compaction.
        const estCachedTokens = estimateCachedInputTokens(
          estimatedInputTokens,
          previousSpendUsage,
        );
        const estInputCostUsd = stepModelCost
          ? (estimateModelUsageCost(
              {
                inputTokens: estimatedInputTokens,
                cachedInputTokens: estCachedTokens,
                outputTokens: 0,
              },
              stepModelCost,
            ) ?? 0)
          : 0;
        const estMillionOutputCostUsd =
          estimateMillionOutputCostForContext(
            estimatedInputTokens,
            stepModelCost,
          ) ?? 0;
        let liveStreamedChars = 0;
        let midStreamDebited = false;
        let midStreamDebitedUsd = 0;
        const speedTracker = new TurnSpeedTracker();
        let lastTpsEmitAt = 0;
        const liveStepToolCalls: string[] = [];

        let stream: Awaited<ReturnType<typeof webAgent.stream>>;
        let streamAttempts = 0;
        let currentMessages = appendTurnDirectiveToUserMessage(
          compactImageVisionContext(stepMessagesWithSteering),
          turnDirectives.join("\n\n"),
        );
        let currentStreamOptions = spendCap.maxOutputTokens
          ? {
              ...fullAgentOptions,
              maxOutputTokens: spendCap.maxOutputTokens,
            }
          : fullAgentOptions;
        const candidateMessages =
          continuationCandidate &&
          !injectedSteeringMessage &&
          estimatedHistoryTokens(continuationCandidate.modelMessages) <=
            estimatedHistoryTokens(stepMessagesWithSteering)
            ? appendTurnDirectiveToUserMessage(
                compactImageVisionContext(continuationCandidate.modelMessages),
                turnDirectives.join("\n\n"),
              )
            : undefined;
        const onPreparedContext: NonNullable<
          OpenAgentCallOptions["preparedContextGuard"]
        >["onPrepared"] = ({ fingerprint, usedCandidate }) => {
          preparedContextFingerprint = fingerprint;
          usedContinuationCandidate = usedCandidate;
        };
        currentStreamOptions = {
          ...currentStreamOptions,
          // The SDK normally prints its entire APICallError/RetryError,
          // including private provider bodies and request payloads. Keep
          // the existing behavior for unrelated errors, but suppress the
          // verified exhausted Gateway envelope: the terminal path records
          // only bounded gateway request IDs and static status metadata.
          onModelStreamError: (error: unknown) => {
            if (
              !exhaustedGatewaySdkRequestIds(error) &&
              !circuitExhaustion(error)
            )
              console.error(error);
          },
          ...(agentOptions.unattendedPromptMode === "pr_review"
            ? {
                onReviewSubmission: (
                  attestation: ReviewSubmissionAttestation,
                ) => {
                  // Two executions suffice to reject an ambiguous result; do not
                  // retain repeated payloads beyond that.
                  if (reviewSubmissionAttestations.length >= 2) return;
                  try {
                    if (
                      stepSecretRedactor?.hasSecrets() &&
                      JSON.stringify(
                        stepSecretRedactor.redactUnknown(attestation),
                      ) !== JSON.stringify(attestation)
                    ) {
                      reviewSubmissionAttestationUnsafe = true;
                      return;
                    }
                    reviewSubmissionAttestations.push(attestation);
                  } catch {
                    reviewSubmissionAttestationUnsafe = true;
                  }
                },
              }
            : {}),
          preparedContextGuard: {
            expectedFingerprint: continuationCandidate?.fingerprint,
            candidateMessages,
            onPrepared: onPreparedContext,
          },
        };
        let contextRecoveryTriggered = false;
        const MAX_TRANSIENT_ATTEMPTS = 4;

        while (true) {
          try {
            phaseClock.mark("model_open");
            stepDiagnostics.mark("model_open");
            speedTracker.markModelCallStart();
            stream = await webAgent.stream({
              messages: currentMessages,
              options: currentStreamOptions,
              abortSignal: abortController.signal,
            });
            break;
          } catch (streamErr: unknown) {
            // A failed candidate attempt must never be replayed into a
            // context-overflow recovery or an ordinary transport retry.
            preparedContextFingerprint = undefined;
            usedContinuationCandidate = false;
            currentStreamOptions = {
              ...currentStreamOptions,
              preparedContextGuard: {
                onPrepared: onPreparedContext,
              },
            };
            streamAttempts++;
            if (
              abortController.signal.aborted ||
              (isAbortError(streamErr) &&
                (await checkChatCancelledInternal(chatId, workflowRunId)))
            ) {
              if (!abortController.signal.aborted) abortController.abort();
              throw streamErr;
            }

            // Empty results belong to the workflow's single bounded
            // recovery budget. Do not multiply it by this transport loop.
            if (
              terminalProvider(streamErr) ||
              classifyChatError(streamErr) === "no_output" ||
              (!isAbortError(streamErr) &&
                !isWorkflowStepAutoRecoverable(streamErr))
            )
              throw streamErr;
            const errSignal = String(
              (streamErr as Error)?.message || streamErr || "",
            ).toLowerCase();

            // 1. Context length / maximum token overflow recovery:
            // Intercept token limit errors, compact older tool call/result outputs,
            // and retry the step without crashing the turn.
            const isContextOverflow =
              errSignal.includes("context_length_exceeded") ||
              errSignal.includes("maximum context length") ||
              errSignal.includes("context window") ||
              errSignal.includes("token limit") ||
              errSignal.includes("exceeded the maximum") ||
              errSignal.includes("prompt is too long") ||
              errSignal.includes("too many tokens") ||
              errSignal.includes("max_tokens");

            if (isContextOverflow && !contextRecoveryTriggered) {
              contextRecoveryTriggered = true;
              console.warn(
                `[chat-workflow] Context window limit reached for model ${modelId}. Triggering auto-compaction recovery...`,
              );
              try {
                const {
                  estimateMessagesTokens,
                  maybeCompactMessages,
                  selectProtectedRecentStart,
                } = await import("@entry-agents/agent");
                const preCompactTokens =
                  estimateMessagesTokens(currentMessages);
                let recovered = maybeCompactMessages({
                  messages: currentMessages,
                  model: modelId,
                  compactionThresholdOverride: 0.35,
                });
                if (
                  estimateMessagesTokens(recovered) >= preCompactTokens * 0.9 &&
                  recovered.length > 6
                ) {
                  const tailIdx = selectProtectedRecentStart(recovered);
                  if (tailIdx > 1) {
                    recovered = buildEmergencyCompactionHistory(
                      recovered,
                      tailIdx,
                    );
                    stripDanglingToolCalls(recovered);
                  }
                }
                currentMessages = recovered;
                continue;
              } catch (compactErr) {
                console.warn(
                  "[chat-workflow] Context auto-compaction recovery failed:",
                  compactErr,
                );
              }
            }

            // 2. Comprehensive Transient Gateway & Provider Error Handling:
            // Handle 500, 502 Bad Gateway, 503, 504 Gateway Timeout, 520-524, 429 rate limits,
            // and socket/network drops with jittered exponential backoff.
            const isTransient =
              errSignal.includes("429") ||
              errSignal.includes("rate limit") ||
              errSignal.includes("too many requests") ||
              errSignal.includes("500") ||
              errSignal.includes("502") ||
              errSignal.includes("503") ||
              errSignal.includes("504") ||
              errSignal.includes("520") ||
              errSignal.includes("521") ||
              errSignal.includes("522") ||
              errSignal.includes("524") ||
              errSignal.includes("bad gateway") ||
              errSignal.includes("service unavailable") ||
              errSignal.includes("gateway timeout") ||
              errSignal.includes("internal server error") ||
              errSignal.includes("temporarily unavailable") ||
              errSignal.includes("fetch failed") ||
              errSignal.includes("econnreset") ||
              errSignal.includes("etimedout") ||
              errSignal.includes("econnrefused") ||
              errSignal.includes("socket hang up") ||
              errSignal.includes("broken pipe") ||
              errSignal.includes("circuit") ||
              errSignal.includes("overloaded") ||
              errSignal.includes("at capacity") ||
              errSignal.includes("no healthy upstream");

            const shouldRetryInStep =
              (isTransient ||
                isAbortError(streamErr) ||
                isWorkflowStepAutoRecoverable(streamErr)) &&
              streamAttempts < MAX_TRANSIENT_ATTEMPTS;

            if (shouldRetryInStep) {
              const backoffMs = Math.min(
                2500,
                400 * 1.5 ** streamAttempts + Math.random() * 250,
              );
              console.warn(
                `[chat-workflow] Transient model error on attempt ${streamAttempts} (${errSignal.slice(0, 100)}), retrying in ${Math.round(backoffMs)}ms...`,
              );
              await delayAbortable(backoffMs, abortController.signal);
              continue;
            }

            throw streamErr;
          }
        }

        streamWriter = writable.getWriter();
        coalescingWriter =
          createCoalescingStreamWriter<UIMessageChunk>(streamWriter);

        const liveToolStartedAt: Record<string, number> = {
          ...(lastOriginalMessage?.role === "assistant" &&
          lastOriginalMessage.metadata?.toolStartedAt
            ? lastOriginalMessage.metadata.toolStartedAt
            : {}),
        };
        const baseStepParts: WebAgentUIMessage["parts"] =
          lastOriginalMessage?.role === "assistant" &&
          Array.isArray(lastOriginalMessage.parts)
            ? [...lastOriginalMessage.parts]
            : [];

        const buildLiveAssistantSnapshot = (): WebAgentUIMessage | null => {
          const reasoningParts = streamedReasoningOrder
            .map((id) => streamedReasoningById.get(id) ?? "")
            .filter((text) => text.length > 0)
            .map((text) => ({ type: "reasoning" as const, text }));
          const textParts = streamedTextOrder
            .map((id) => streamedTextById.get(id) ?? "")
            .filter((text) => text.length > 0)
            .map((text) => ({ type: "text" as const, text }));
          const toolParts = liveStepToolOrder
            .map((id) => liveStepToolParts.get(id))
            .filter(
              (p): p is WebAgentUIMessage["parts"][number] => p !== undefined,
            );
          if (
            reasoningParts.length === 0 &&
            textParts.length === 0 &&
            toolParts.length === 0
          ) {
            return null;
          }
          const stepStartPrefix: WebAgentUIMessage["parts"] =
            hasEmittedStepStartInInvocation || baseStepParts.length > 0
              ? [{ type: "step-start" as const }]
              : [];
          const snapshotParts: WebAgentUIMessage["parts"] = [
            ...baseStepParts,
            ...stepStartPrefix,
            ...reasoningParts,
            ...textParts,
            ...toolParts,
          ];
          const baseMeta = withModelMetadata(
            lastOriginalMessage?.role === "assistant"
              ? lastOriginalMessage.metadata
              : undefined,
            selectedModelId,
            modelId,
          );
          let snapshot: WebAgentUIMessage = {
            id: messageId,
            role: "assistant",
            parts: snapshotParts,
            metadata: {
              ...baseMeta,
              ...(totalMessageUsage ? { totalMessageUsage } : {}),
              ...(lastStepUsage ? { lastStepUsage } : {}),
              ...(totalMessageCost !== undefined ? { totalMessageCost } : {}),
              ...(lastStepCost !== undefined ? { lastStepCost } : {}),
              ...(requiredUsageUnverified
                ? { usageCostUnverified: true as const }
                : {}),
              ...(liveStepBreakdown.length > 0
                ? { stepBreakdown: liveStepBreakdown }
                : {}),
              ...(Object.keys(liveToolStartedAt).length > 0
                ? { toolStartedAt: { ...liveToolStartedAt } }
                : {}),
            },
          };
          if (stepSecretRedactor?.hasSecrets()) {
            snapshot = stepSecretRedactor.redactUnknown(snapshot);
          }
          return snapshot;
        };

        midStepCheckpointWriter = createMidStepCheckpointWriter({
          snapshot: buildLiveAssistantSnapshot,
          persist: (snapshot) =>
            persistAssistantMessageInternal(chatId, snapshot, workflowRunId),
        });
        const maybeScheduleMidStepCheckpoint = midStepCheckpointWriter.schedule;

        phaseClock.mark("stream_and_tools");
        stepDiagnostics.mark("stream_and_tools");
        for await (const part of stream.toUIMessageStream<WebAgentUIMessage>({
          originalMessages,
          generateMessageId: () => messageId,
          sendStart: false,
          sendFinish: false,
          // Never let raw provider/gateway error text (Opencode Zen, upstream
          // model APIs, etc.) reach the client as an in-stream "error" chunk --
          // route it through the same sanitizer used for setup/transport
          // failures below.
          onError: (err) => {
            const formatted =
              formatActionableToolStreamError(err) ??
              toFriendlyChatErrorText(err);
            return stepSecretRedactor?.hasSecrets()
              ? stepSecretRedactor.redact(formatted)
              : formatted;
          },
          messageMetadata: ({ part: streamPart }) => {
            if (streamPart.type.startsWith("tool-")) {
              observedInvocationToolActivity = true;
            }
            // The SDK calls this before formatting a top-level error into a
            // safe UI string. Preserve its typed original server-side; tool
            // output errors must remain tool results, not fatal model errors.
            if (streamPart.type === "error") {
              const raw = streamPart.error;
              if (
                rawTopLevelStreamError === undefined ||
                (!terminalProvider(rawTopLevelStreamError) &&
                  terminalProvider(raw))
              )
                rawTopLevelStreamError = raw;
              return undefined;
            }
            speedTracker.onStreamChunk(streamPart);

            if (
              streamPart.type === "text-delta" ||
              streamPart.type === "reasoning-delta" ||
              streamPart.type === "tool-input-delta" ||
              streamPart.type === "tool-call"
            ) {
              const nowMs = Date.now();
              const partRecord = streamPart as Record<string, unknown>;
              if (
                streamPart.type === "tool-call" &&
                typeof partRecord.toolName === "string"
              ) {
                liveStepToolCalls.push(partRecord.toolName);
              }
              const chunkText =
                typeof partRecord.text === "string"
                  ? partRecord.text
                  : typeof partRecord.textDelta === "string"
                    ? partRecord.textDelta
                    : typeof partRecord.delta === "string"
                      ? partRecord.delta
                      : streamPart.type === "tool-call"
                        ? JSON.stringify(
                            partRecord.input ?? partRecord.args ?? "",
                          )
                        : "";
              liveStreamedChars += chunkText.length;
              const liveOutputTokens = Math.ceil(liveStreamedChars / 3.8);

              const stepLiveTps =
                speedTracker.getLiveDecodeTokPerSec(liveOutputTokens);
              if (stepLiveTps !== null) {
                liveTps = stepLiveTps;
              }

              if (!midStreamDebited && stepModelCost) {
                const liveStepCostUsd =
                  estInputCostUsd +
                  (liveOutputTokens / 1_000_000) * estMillionOutputCostUsd;
                const liveStepCostCents =
                  billedUsageMicros(liveStepCostUsd, mainMultiplier) / 10_000;

                const wouldExhaustWindow =
                  remainingWindowBudgetCents !== null &&
                  !windowExhausted &&
                  remainingWindowBudgetCents - liveStepCostCents <= 0;
                const wouldExhaustCredit =
                  enforceCreditBlock &&
                  !creditExhausted &&
                  remainingBalanceCents - liveStepCostCents <= 0;
                // Turn cap (MAX_TURN_SPEND_CENTS) must abort MID-STREAM too:
                // a single long step (agentic loop with many tool calls) can
                // blow far past the cap if the check waits for finish-step.
                const wouldCapTurn =
                  !turnSpendCapped &&
                  liveStepCostUsd * 100 >=
                    remainingTurnForMultiplier(mainMultiplier);

                if (wouldExhaustWindow || wouldExhaustCredit || wouldCapTurn) {
                  midStreamDebited = true;
                  midStreamDebitedUsd = liveStepCostUsd;
                  lastStepCost = liveStepCostUsd;
                  totalMessageCost = (totalMessageCost ?? 0) + liveStepCostUsd;
                  recordDebit(liveStepCostUsd, {
                    billingReference: `${mainStepBillingReference}:midstream`,
                    modelId,
                    description: `Usage: ${modelId}`,
                  });
                  const debitedCents = Math.max(
                    0,
                    Math.ceil(liveStepCostCents),
                  );
                  if (enforceCreditBlock) {
                    remainingBalanceCents -= debitedCents;
                    if (remainingBalanceCents <= 0) {
                      creditExhausted = true;
                    }
                  }
                  if (remainingWindowBudgetCents !== null) {
                    remainingWindowBudgetCents -= debitedCents;
                    if (remainingWindowBudgetCents <= 0) {
                      windowExhausted = true;
                    }
                  }
                  if (wouldCapTurn) {
                    turnSpendCapped = true;
                  }
                  abortController.abort();
                  return {
                    selectedModelId,
                    modelId,
                    lastStepCost,
                    totalMessageCost,
                    ...(liveTps !== undefined ? { tps: liveTps } : {}),
                    ...(liveTurnSpeed.firstStepTtftMs !== null
                      ? { ttftMs: liveTurnSpeed.firstStepTtftMs }
                      : {}),
                    ...(liveTurnSpeed.avgTtftMs !== null
                      ? { avgTtftMs: liveTurnSpeed.avgTtftMs }
                      : {}),
                    ...(liveTurnSpeed.totalTtftMs !== null
                      ? { totalTtftMs: liveTurnSpeed.totalTtftMs }
                      : {}),
                    ...(liveTurnSpeed.totalDecodeMs !== null
                      ? { totalDecodeMs: liveTurnSpeed.totalDecodeMs }
                      : {}),
                    ...(liveStepBreakdown.length > 0
                      ? { stepBreakdown: liveStepBreakdown }
                      : {}),
                    ...(creditExhausted ? { creditExhausted: true } : {}),
                    ...(windowExhausted ? { windowExhausted: true } : {}),
                    ...(turnSpendCapped ? { turnSpendCapped: true } : {}),
                  } satisfies WebAgentMessageMetadata;
                }
              }

              if (
                typeof liveTps === "number" &&
                nowMs - lastTpsEmitAt >= 2500
              ) {
                lastTpsEmitAt = nowMs;
                return {
                  selectedModelId,
                  modelId,
                  tps: liveTps,
                  ...(liveTurnSpeed.firstStepTtftMs !== null
                    ? { ttftMs: liveTurnSpeed.firstStepTtftMs }
                    : {}),
                  ...(liveTurnSpeed.avgTtftMs !== null
                    ? { avgTtftMs: liveTurnSpeed.avgTtftMs }
                    : {}),
                  ...(liveTurnSpeed.totalTtftMs !== null
                    ? { totalTtftMs: liveTurnSpeed.totalTtftMs }
                    : {}),
                  ...(liveTurnSpeed.totalDecodeMs !== null
                    ? { totalDecodeMs: liveTurnSpeed.totalDecodeMs }
                    : {}),
                  ...(totalMessageUsage ? { totalMessageUsage } : {}),
                  ...(lastStepUsage ? { lastStepUsage } : {}),
                  ...(totalMessageCost !== undefined
                    ? { totalMessageCost }
                    : {}),
                  ...(liveStepBreakdown.length > 0
                    ? { stepBreakdown: liveStepBreakdown }
                    : {}),
                } satisfies WebAgentMessageMetadata;
              }
            }

            if (streamPart.type === "finish-step") {
              stepFinishedThisInvocation = true;
              currentInvocationFinishReason = streamPart.finishReason;

              const enrichedStepUsage = enrichUsageWithProviderCache(
                streamPart.usage,
                streamPart.providerMetadata,
              );
              lastStepUsage = enrichedStepUsage;
              if (
                streamPart.finishReason !== "error" &&
                (!validRequiredUsage(enrichedStepUsage?.inputTokens) ||
                  !validRequiredUsage(enrichedStepUsage?.outputTokens))
              ) {
                requiredUsageUnverified = true;
                console.warn("[workflow] Required model usage unverified", {
                  workflowRunId,
                  stepNumber,
                  modelId,
                  missingInput: !validRequiredUsage(
                    enrichedStepUsage?.inputTokens,
                  ),
                  missingOutput: !validRequiredUsage(
                    enrichedStepUsage?.outputTokens,
                  ),
                });
              }
              if (enrichedStepUsage) {
                totalMessageUsage = totalMessageUsage
                  ? addLanguageModelUsage(totalMessageUsage, enrichedStepUsage)
                  : enrichedStepUsage;
              }
              // AI SDK v6 `outputTokens` already includes reasoning & tool-call tokens;
              // do not double-count `reasoningTokens`.
              const stepOutputTokens =
                enrichedStepUsage?.outputTokens ??
                Math.ceil(liveStreamedChars / 3.8);
              liveStreamedChars = 0;

              const sdkTtftMs = (
                streamPart as {
                  performance?: { timeToFirstOutputMs?: number };
                }
              ).performance?.timeToFirstOutputMs;
              const stepReasoningTokens =
                enrichedStepUsage?.outputTokenDetails?.reasoningTokens ??
                enrichedStepUsage?.reasoningTokens ??
                0;
              const stepTiming = speedTracker.finalizeStep({
                outputTokens: stepOutputTokens,
                reasoningTokens: stepReasoningTokens,
                sdkTtftMs,
              });

              const stepCost = estimateStepCost(
                streamPart.providerMetadata,
                modelId,
                enrichedStepUsage,
                modelCostCatalog,
              );
              if (
                streamPart.finishReason !== "error" &&
                stepCost === undefined
              ) {
                requiredUsageUnverified = true;
                console.warn("[workflow] Model usage cost unverified", {
                  workflowRunId,
                  stepNumber,
                  modelId,
                });
              }
              if (stepCost !== undefined) {
                const residualCostUsd = Math.max(
                  0,
                  stepCost - midStreamDebitedUsd,
                );
                lastStepCost = stepCost;
                totalMessageCost =
                  (totalMessageCost ?? 0) - midStreamDebitedUsd + stepCost;

                if (residualCostUsd > 0) {
                  // Persist the exact step cost (or any residual above a
                  // mid-stream debit) under a stable workflow/step reference.
                  // The DB owns sub-cent carry and idempotency, not this
                  // process, so durable replay cannot miss or double-charge.
                  const stepCostCents = Math.max(
                    0,
                    Math.ceil(
                      billedUsageMicros(residualCostUsd, mainMultiplier) /
                        10_000,
                    ),
                  );
                  recordDebit(residualCostUsd, {
                    billingReference: midStreamDebited
                      ? `${mainStepBillingReference}:final`
                      : mainStepBillingReference,
                    modelId,
                    description: `Usage: ${modelId}`,
                  });

                  if (enforceCreditBlock) {
                    remainingBalanceCents -= stepCostCents;
                    if (remainingBalanceCents <= 0 && !creditExhausted) {
                      creditExhausted = true;
                      abortController.abort();
                    }
                  }

                  if (remainingWindowBudgetCents !== null) {
                    remainingWindowBudgetCents -= stepCostCents;
                    if (remainingWindowBudgetCents <= 0) {
                      windowExhausted = true;
                      abortController.abort();
                    }
                  }
                }

                if (!turnSpendCapped && turnCostExhausted()) {
                  turnSpendCapped = true;
                  abortController.abort();
                }
              }
              liveStepBreakdown = [
                ...liveStepBreakdown,
                {
                  stepNumber: liveStepBreakdown.length + 1,
                  modelId,
                  finishReason: streamPart.finishReason,
                  rawFinishReason: streamPart.rawFinishReason,
                  usage: enrichedStepUsage,
                  cost: stepCost,
                  ...(streamPart.finishReason !== "error" &&
                  (stepCost === undefined ||
                    !validRequiredUsage(enrichedStepUsage?.inputTokens) ||
                    !validRequiredUsage(enrichedStepUsage?.outputTokens))
                    ? { usageCostUnverified: true as const }
                    : {}),
                  toolCallNames:
                    liveStepToolCalls.length > 0
                      ? [...liveStepToolCalls]
                      : undefined,
                  tps: stepTiming.decodeTokPerSec,
                  ...(stepTiming.ttftMs !== null
                    ? { ttftMs: stepTiming.ttftMs }
                    : {}),
                  ...(stepTiming.decodeMs !== null
                    ? { decodeMs: stepTiming.decodeMs }
                    : {}),
                  ...(stepTiming.decodeTokens > 0
                    ? { decodeTokens: stepTiming.decodeTokens }
                    : {}),
                  ...(stepTiming.includesHiddenReasoning
                    ? { includesHiddenReasoning: true }
                    : {}),
                },
              ];
              liveStepToolCalls.length = 0;

              liveTurnSpeed = aggregateTurnSpeedFromSteps(liveStepBreakdown);
              liveTps = liveTurnSpeed.decodeTokPerSec;

              stepFinishReasons = [
                ...stepFinishReasons,
                {
                  finishReason: streamPart.finishReason,
                  rawFinishReason: streamPart.rawFinishReason,
                },
              ];
              return {
                selectedModelId,
                modelId,
                lastStepUsage,
                totalMessageUsage,
                lastStepCost,
                totalMessageCost,
                stepBreakdown: liveStepBreakdown,
                ...(requiredUsageUnverified
                  ? { usageCostUnverified: true as const }
                  : {}),
                tps: liveTurnSpeed.decodeTokPerSec,
                ...(liveTurnSpeed.firstStepTtftMs !== null
                  ? { ttftMs: liveTurnSpeed.firstStepTtftMs }
                  : {}),
                ...(liveTurnSpeed.avgTtftMs !== null
                  ? { avgTtftMs: liveTurnSpeed.avgTtftMs }
                  : {}),
                ...(liveTurnSpeed.totalTtftMs !== null
                  ? { totalTtftMs: liveTurnSpeed.totalTtftMs }
                  : {}),
                ...(liveTurnSpeed.totalDecodeMs !== null
                  ? { totalDecodeMs: liveTurnSpeed.totalDecodeMs }
                  : {}),
                lastStepFinishReason: streamPart.finishReason,
                lastStepRawFinishReason: streamPart.rawFinishReason,
                stepFinishReasons,
                ...(creditExhausted ? { creditExhausted: true } : {}),
                ...(windowExhausted ? { windowExhausted: true } : {}),
                ...(turnSpendCapped ? { turnSpendCapped: true } : {}),
              } satisfies WebAgentMessageMetadata;
            }
            return undefined;
          },
          onFinish: ({ responseMessage: finishedResponseMessage }) => {
            responseMessage = finishedResponseMessage;
          },
        })) {
          if (part.type.startsWith("tool-")) {
            observedInvocationToolActivity = true;
          }
          if (part.type === "start-step") {
            hasEmittedStepStartInInvocation = true;
          } else if (part.type === "finish-step") {
            hasEmittedFinishStepInInvocation = true;
          } else if (
            part.type === "text-start" &&
            typeof part.id === "string"
          ) {
            if (!streamedTextById.has(part.id)) {
              streamedTextById.set(part.id, "");
              streamedTextOrder.push(part.id);
            }
          } else if (
            part.type === "text-delta" &&
            typeof part.id === "string" &&
            typeof part.delta === "string"
          ) {
            if (!streamedTextById.has(part.id)) {
              streamedTextById.set(part.id, "");
              streamedTextOrder.push(part.id);
            }
            streamedTextById.set(
              part.id,
              (streamedTextById.get(part.id) ?? "") + part.delta,
            );
            maybeScheduleMidStepCheckpoint(false);
          } else if (
            part.type === "reasoning-start" &&
            typeof part.id === "string"
          ) {
            if (!streamedReasoningById.has(part.id)) {
              streamedReasoningById.set(part.id, "");
              streamedReasoningOrder.push(part.id);
            }
          } else if (
            part.type === "reasoning-delta" &&
            typeof part.id === "string" &&
            typeof part.delta === "string"
          ) {
            if (!streamedReasoningById.has(part.id)) {
              streamedReasoningById.set(part.id, "");
              streamedReasoningOrder.push(part.id);
            }
            streamedReasoningById.set(
              part.id,
              (streamedReasoningById.get(part.id) ?? "") + part.delta,
            );
            maybeScheduleMidStepCheckpoint(false);
          } else if (
            part.type === "tool-input-available" &&
            typeof part.toolCallId === "string" &&
            typeof part.toolName === "string"
          ) {
            if (!liveStepToolParts.has(part.toolCallId)) {
              liveStepToolOrder.push(part.toolCallId);
            }
            if (liveToolStartedAt[part.toolCallId] === undefined) {
              liveToolStartedAt[part.toolCallId] = Date.now();
            }
            liveStepToolParts.set(part.toolCallId, {
              type: `tool-${part.toolName}`,
              toolCallId: part.toolCallId,
              state: "input-available",
              input: part.input,
            } as unknown as WebAgentUIMessage["parts"][number]);
            maybeScheduleMidStepCheckpoint(true);
          } else if (
            part.type === "tool-output-available" &&
            typeof part.toolCallId === "string"
          ) {
            const existing = liveStepToolParts.get(part.toolCallId) as
              | {
                  type?: string;
                  toolCallId?: string;
                  input?: unknown;
                }
              | undefined;
            if (existing?.type) {
              liveStepToolParts.set(part.toolCallId, {
                type: existing.type,
                toolCallId: part.toolCallId,
                state: "output-available",
                input: existing.input,
                output: part.output,
                ...(part.preliminary !== undefined
                  ? { preliminary: part.preliminary }
                  : {}),
              } as unknown as WebAgentUIMessage["parts"][number]);
              maybeScheduleMidStepCheckpoint(!part.preliminary);
            }
          } else if (
            part.type === "tool-input-error" &&
            typeof part.toolCallId === "string" &&
            typeof part.toolName === "string"
          ) {
            if (!liveStepToolParts.has(part.toolCallId)) {
              liveStepToolOrder.push(part.toolCallId);
            }
            const rawErr =
              "errorText" in part && typeof part.errorText === "string"
                ? part.errorText
                : "Invalid tool input";
            liveStepToolParts.set(part.toolCallId, {
              type: `tool-${part.toolName}`,
              toolCallId: part.toolCallId,
              state: "output-error",
              input: "input" in part ? part.input : undefined,
              errorText: rawErr,
            } as unknown as WebAgentUIMessage["parts"][number]);
            maybeScheduleMidStepCheckpoint(true);
          } else if (
            part.type === "tool-output-error" &&
            typeof part.toolCallId === "string"
          ) {
            const existing = liveStepToolParts.get(part.toolCallId) as
              | {
                  type?: string;
                  toolCallId?: string;
                  input?: unknown;
                }
              | undefined;
            if (existing?.type) {
              liveStepToolParts.set(part.toolCallId, {
                type: existing.type,
                toolCallId: part.toolCallId,
                state: "output-error",
                input: existing.input,
                errorText: part.errorText,
              } as unknown as WebAgentUIMessage["parts"][number]);
              maybeScheduleMidStepCheckpoint(true);
            }
          }
          if (
            agentOptions.unattendedPromptMode === "pr_review" &&
            "toolCallId" in part &&
            typeof part.toolCallId === "string" &&
            "providerExecuted" in part &&
            part.providerExecuted === true
          ) {
            providerExecutedToolCallIds.add(part.toolCallId);
          }
          if (part.type === "error") {
            const errorText =
              "errorText" in part && typeof part.errorText === "string"
                ? part.errorText
                : "Interrupted model stream";
            inStreamErrorText = errorText;
            continue;
          }
          if (
            part.type === "text-delta" ||
            part.type === "reasoning-delta" ||
            part.type === "tool-input-start" ||
            part.type === "tool-input-delta" ||
            part.type === "tool-input-available" ||
            part.type === "tool-input-error" ||
            part.type === "tool-output-available" ||
            part.type === "tool-output-error"
          ) {
            didWriteOutputToWritable = true;
          }
          if (!streamWriteFailed) {
            try {
              coalescingWriter.write(part);
            } catch (writeError) {
              streamWriteFailed = true;
              const errorName = (writeError as { name?: unknown })?.name;
              const isDisconnect =
                errorName === "AbortError" || errorName === "ResponseAborted";
              if (!isDisconnect) {
                console.warn(
                  "[workflow] Writable stream sink error in runAgentStep; continuing step execution and DB checkpointing:",
                  writeError,
                );
              }
            }
          }
        }
        phaseClock.mark("checkpoint_drain");
        stepDiagnostics.mark("checkpoint_drain");
        await midStepCheckpointWriter.close();
        phaseClock.mark("stream_flush");
        stepDiagnostics.mark("stream_flush");
        if (!streamWriteFailed) {
          try {
            const activeWriter = coalescingWriter;
            await waitWithinDeadline(() => activeWriter.flush(), 20_000);
          } catch (writeError) {
            streamWriteFailed = true;
            const errorName = (writeError as { name?: unknown })?.name;
            const isDisconnect =
              errorName === "AbortError" || errorName === "ResponseAborted";
            if (!isDisconnect) {
              console.warn(
                "[workflow] Writable stream sink flush error in runAgentStep; continuing step execution and DB checkpointing:",
                writeError,
              );
            }
          }
        }

        // Reconcile any streamed text/reasoning segments that onFinish omitted or truncated
        const combinedStreamedReasoning = streamedReasoningOrder
          .map((id) => streamedReasoningById.get(id) ?? "")
          .join("")
          .trim();
        const combinedStreamedText = streamedTextOrder
          .map((id) => streamedTextById.get(id) ?? "")
          .join("")
          .trim();
        if (
          combinedStreamedText.length > 0 ||
          combinedStreamedReasoning.length > 0 ||
          liveStepToolOrder.length > 0 ||
          stepFinishedThisInvocation
        ) {
          if (responseMessage == null) {
            const recoveredParts: WebAgentUIMessage["parts"] = [
              ...baseStepParts,
              ...(hasEmittedStepStartInInvocation || baseStepParts.length > 0
                ? [{ type: "step-start" as const }]
                : []),
              ...streamedReasoningOrder
                .map((id) => streamedReasoningById.get(id) ?? "")
                .filter((text) => text.length > 0)
                .map((text) => ({ type: "reasoning" as const, text })),
              ...streamedTextOrder
                .map((id) => streamedTextById.get(id) ?? "")
                .filter((text) => text.length > 0)
                .map((text) => ({ type: "text" as const, text })),
              ...liveStepToolOrder
                .map((id) => liveStepToolParts.get(id))
                .filter(
                  (p): p is WebAgentUIMessage["parts"][number] =>
                    p !== undefined,
                ),
            ];
            responseMessage = {
              id: messageId,
              role: "assistant",
              parts: recoveredParts,
            } as WebAgentUIMessage;
          } else {
            const existingParts = Array.isArray(responseMessage.parts)
              ? responseMessage.parts
              : [];
            const existingText = existingParts
              .filter(
                (p): p is { type: "text"; text: string } =>
                  p != null &&
                  typeof p === "object" &&
                  (p as { type?: unknown }).type === "text" &&
                  typeof (p as { text?: unknown }).text === "string",
              )
              .map((p) => p.text)
              .join("")
              .trim();
            if (
              combinedStreamedText.length > 0 &&
              existingText.length < combinedStreamedText.length
            ) {
              const nonTextParts = existingParts.filter(
                (p) =>
                  p == null ||
                  typeof p !== "object" ||
                  (p as { type?: unknown }).type !== "text",
              );
              const mergedTextParts = streamedTextOrder
                .map((id) => streamedTextById.get(id) ?? "")
                .filter((text) => text.length > 0)
                .map((text) => ({ type: "text" as const, text }));
              responseMessage = {
                ...responseMessage,
                parts: [...nonTextParts, ...mergedTextParts],
              } as WebAgentUIMessage;
            }
          }
        }

        return stream;
      },
    );

    phaseClock.mark("model_result");
    stepDiagnostics.mark("model_result");
    if (rawTopLevelStreamError !== undefined) {
      // Observe metadata rejections without replacing the original provider
      // error with AI_NoOutputGeneratedError when no assistant was produced.
      for (const promise of [
        result.totalUsage,
        result.finishReason,
        result.rawFinishReason,
        result.response,
        result.steps,
      ]) {
        void Promise.resolve(promise).catch(() => {});
      }
      throw rawTopLevelStreamError;
    }
    if (responseMessage == null) {
      throw new Error("Agent stream finished without a response message");
    }

    responseMessage = {
      ...responseMessage,
      metadata: withModelMetadata(
        responseMessage.metadata,
        selectedModelId,
        modelId,
      ),
    };

    let rawStepUsage: LanguageModelUsage | undefined;
    let finishReason: FinishReason =
      stepFinishReasons.at(-1)?.finishReason ?? "stop";
    let rawFinishReason: string | undefined =
      stepFinishReasons.at(-1)?.rawFinishReason;
    let response: { messages: ModelMessage[] } = { messages: [] };
    let rawSteps: Awaited<typeof result.steps> = [];

    let rawStepUsageIncludesExisting = false;
    let reviewSubmissionMetadataReconstructed = false;
    try {
      const resolved = await settleStreamMetadata(
        () =>
          [
            result.totalUsage,
            result.finishReason,
            result.rawFinishReason,
            result.response,
            result.steps,
          ] as const,
      );
      rawStepUsage = resolved[0];
      finishReason = resolved[1];
      rawFinishReason = resolved[2];
      response = resolved[3] as { messages: ModelMessage[] };
      // A missing/malformed receipt collection is not a successful empty
      // collection. Enter the existing metadata recovery path, which requires
      // positive observed progress and rejects unconfirmed tool completion.
      if (!isSdkStepReceiptCollection(resolved[4])) {
        throw new Error("Agent step receipt collection was invalid");
      }
      rawSteps = resolved[4];
    } catch (metadataError) {
      const deadlineExpired =
        metadataError instanceof StreamMetadataUnconfirmedError;
      const recoveryEligible =
        !deadlineExpired &&
        (stepFinishedThisInvocation || didWriteOutputToWritable);
      // SDK rejection objects may contain provider bodies, credentials and
      // messages. Log only bounded, locally derived evidence; preserve the
      // original exception for existing classification and recovery decisions.
      console.warn("[workflow] Stream metadata promises rejected", {
        phase: "stream-metadata-settlement",
        deadlineExpired,
        invocationFinishObserved: currentInvocationFinishReason !== undefined,
        otherFinish: currentInvocationFinishReason === "other",
        stepFinished: stepFinishedThisInvocation,
        streamOutputObserved: didWriteOutputToWritable,
        streamWriteFailed,
        liveToolCount: Math.min(liveStepToolParts.size, 1_000_000_000),
        recoveryEligible,
      });
      if (deadlineExpired) {
        // No bound expired while active model/tools ran; the UI stream already
        // closed. Preserve saved output and metered receipts, but an absent
        // final result cannot certify usage, finish or safe replay.
        stepMetadataUnconfirmed = true;
        throw metadataError;
      }
      if (!recoveryEligible) {
        throw metadataError;
      }
      rawStepUsage = totalMessageUsage ?? lastStepUsage;
      rawStepUsageIncludesExisting = Boolean(totalMessageUsage);
      const reconstructed = reconstructStepModelMessages({
        streamedTextOrder,
        streamedTextById,
        liveStepToolOrder,
        liveStepToolParts,
      });
      response = { messages: reconstructed.messages };
      reviewSubmissionMetadataReconstructed = true;
      // A dropped metadata stream does not prove that an initiated tool
      // completed. An incomplete tool cannot be silently downgraded to a
      // successful stop or automatically replayed.
      if (liveStepToolParts.size > reconstructed.completedToolCount) {
        throw new Error(
          "Provider stream ended before tool completion could be confirmed",
          { cause: metadataError },
        );
      }
      // Never continue a tool-calls loop without at least one completed
      // (tool-call, tool-result) pair in response.messages; otherwise the next
      // step replays the exact same prompt with amnesia and repeats forever.
      if (
        finishReason === "tool-calls" &&
        reconstructed.completedToolCount === 0
      ) {
        finishReason = "stop";
      }
    }

    const steps = rawSteps.map(projectSdkStepReceipt);

    // The raw SDK total spans every model step. Never enrich that sum with
    // only the last step's metadata (which can fabricate a complete zero
    // for earlier omitted receipts). Live fallback is already accumulated
    // from enriched finish-step receipts and retains its coverage marker.
    const stepUsage =
      rawStepUsage && steps.length > 0
        ? reconcileAggregateCacheUsage(
            rawStepUsage,
            steps.map((step) => step.usage),
          )
        : rawStepUsage &&
            (rawStepUsageIncludesExisting || rawStepUsage === lastStepUsage)
          ? rawStepUsage
          : rawStepUsage
            ? reconcileAggregateCacheUsage(rawStepUsage, [])
            : undefined;

    if (stepUsage) {
      responseMessage = {
        ...responseMessage,
        metadata: {
          ...responseMessage.metadata,
          totalMessageUsage:
            existingTotalMessageUsage && !rawStepUsageIncludesExisting
              ? addLanguageModelUsage(existingTotalMessageUsage, stepUsage)
              : stepUsage,
        },
      };
    }

    const resolvedStepCost = (step: (typeof steps)[number]) => {
      const live = liveStepBreakdown.find(
        (b) =>
          b.stepNumber === existingStepBreakdown.length + step.stepNumber + 1,
      );
      if (live?.usageCostUnverified) return live.cost;
      return estimateStepCost(
        step.providerMetadata,
        modelId,
        step.usage,
        modelCostCatalog,
      );
    };
    const stepsCost = steps.reduce<number | undefined>((sum, step) => {
      const cost = resolvedStepCost(step);
      // Resolved SDK receipts are also authoritative observations when a
      // finish-step UI part was not delivered. Apply the same stop fence.
      if (
        step.finishReason !== "error" &&
        !requiredUsageUnverified &&
        (cost === undefined ||
          !validRequiredUsage(step.usage?.inputTokens) ||
          !validRequiredUsage(step.usage?.outputTokens))
      ) {
        requiredUsageUnverified = true;
        console.warn("[workflow] Resolved model usage cost unverified", {
          workflowRunId,
          stepNumber,
          modelId,
        });
      }
      if (cost === undefined) {
        return sum;
      }
      return (sum ?? 0) + cost;
    }, undefined);

    // Per-step breakdown for the "what made up this cost" dropdown on the
    // usage pill -- one entry per model step in this turn, carrying the
    // model, token usage, estimated cost, and which tools it called.
    // Only the default, operator-configured web Gateway is the trusted
    // source of the opaque receipt. Alternative per-call gateways may emit
    // identically shaped headers; do not learn from them. Extract once from
    // each exact SDK response, never a previous step or reconstructed stream.
    const managedGateway =
      Boolean(process.env.GATEWAY_BASE_URL) &&
      !(
        typeof fullAgentOptions.model === "object" &&
        fullAgentOptions.model?.gatewayConfig
      );
    const newStepBreakdown: WebAgentStepCostBreakdown[] = steps.map((step) => {
      const gatewayRouteEvidence = readManagedGatewayRouteEvidence(
        step.response?.headers,
        managedGateway,
      );
      const targetStepNumber =
        existingStepBreakdown.length + step.stepNumber + 1;
      const liveStep = liveStepBreakdown.find(
        (b) => b.stepNumber === targetStepNumber,
      );
      return {
        stepNumber: targetStepNumber,
        modelId: step.model?.modelId ?? modelId,
        finishReason: step.finishReason,
        rawFinishReason: step.rawFinishReason,
        usage: step.usage,
        ...(gatewayRouteEvidence ? { gatewayRouteEvidence } : {}),
        cost: resolvedStepCost(step),
        ...(liveStep?.usageCostUnverified ||
        (step.finishReason !== "error" &&
          (resolvedStepCost(step) === undefined ||
            !validRequiredUsage(step.usage?.inputTokens) ||
            !validRequiredUsage(step.usage?.outputTokens)))
          ? { usageCostUnverified: true as const }
          : {}),
        toolCallNames: step.toolCallNames ?? liveStep?.toolCallNames,
        ...(liveStep?.tps !== undefined ? { tps: liveStep.tps } : {}),
        ...(liveStep?.ttftMs !== undefined ? { ttftMs: liveStep.ttftMs } : {}),
        ...(liveStep?.decodeMs !== undefined
          ? { decodeMs: liveStep.decodeMs }
          : {}),
        ...(liveStep?.decodeTokens !== undefined
          ? { decodeTokens: liveStep.decodeTokens }
          : {}),
        ...(liveStep?.includesHiddenReasoning
          ? { includesHiddenReasoning: true }
          : {}),
      };
    });
    const stepBreakdown = [...existingStepBreakdown, ...newStepBreakdown];
    const finalTurnSpeed = aggregateTurnSpeedFromSteps(stepBreakdown);
    responseMessage = {
      ...responseMessage,
      metadata: {
        ...responseMessage.metadata,
        stepBreakdown,
        ...(requiredUsageUnverified
          ? { usageCostUnverified: true as const }
          : {}),
        ...(finalTurnSpeed.decodeTokPerSec !== null
          ? { tps: finalTurnSpeed.decodeTokPerSec }
          : finalTurnSpeed.firstStepTtftMs !== null
            ? { tps: null }
            : liveTps !== undefined
              ? { tps: liveTps }
              : {}),
        ...(finalTurnSpeed.firstStepTtftMs !== null
          ? { ttftMs: finalTurnSpeed.firstStepTtftMs }
          : {}),
        ...(finalTurnSpeed.avgTtftMs !== null
          ? { avgTtftMs: finalTurnSpeed.avgTtftMs }
          : {}),
        ...(finalTurnSpeed.totalTtftMs !== null
          ? { totalTtftMs: finalTurnSpeed.totalTtftMs }
          : {}),
        ...(finalTurnSpeed.totalDecodeMs !== null
          ? { totalDecodeMs: finalTurnSpeed.totalDecodeMs }
          : {}),
      },
    };

    const resolvedTotalCost =
      stepsCost !== undefined
        ? (existingTotalMessageCost ?? 0) +
          stepsCost +
          subagentCostThisStep +
          imageCostThisStep
        : totalMessageCost !== undefined
          ? totalMessageCost
          : subagentCostThisStep + imageCostThisStep > 0
            ? (existingTotalMessageCost ?? 0) +
              subagentCostThisStep +
              imageCostThisStep
            : undefined;

    if (resolvedTotalCost !== undefined) {
      responseMessage = {
        ...responseMessage,
        metadata: {
          ...responseMessage.metadata,
          lastStepCost,
          totalMessageCost: resolvedTotalCost,
        },
      };
    }

    if (stepSecretRedactor?.hasSecrets()) {
      responseMessage = stepSecretRedactor.redactUnknown(responseMessage);
    }

    if (finishReason === "other") {
      const providerQuotaExhausted = detectProviderQuotaExhaustion(
        finishReason,
        extractPlainText(responseMessage.parts),
      );
      const diagnostic = buildOtherFinishDiagnostic({
        workflowRunId,
        selectedModelId,
        modelId,
        modelCatalog: modelCostCatalog,
        finishReason,
        rawFinishReason,
        stepUsage,
        steps,
        phase: "resolved",
        invocationFinishReason: currentInvocationFinishReason,
        metadataReconstructed: reviewSubmissionMetadataReconstructed,
        metadataUnconfirmed: stepMetadataUnconfirmed,
        stepFinished: stepFinishedThisInvocation,
        streamOutputObserved: didWriteOutputToWritable,
        streamWriteFailed,
        liveToolCount: liveStepToolParts.size,
        providerQuotaExhausted,
      });
      console.warn(
        `[workflow] Agent step finished with reason 'other':\n${JSON.stringify(diagnostic)}`,
      );
      if (providerQuotaExhausted) {
        console.warn(
          "[workflow] Detected provider-side quota exhaustion; triggering fast recovery.",
        );
        inStreamErrorText = inStreamErrorText ?? "Provider quota reached";
      }
    }

    const stepFinishedAt = new Date();
    const safeResponseMessages = stepSecretRedactor?.hasSecrets()
      ? stepSecretRedactor.redactUnknown(response.messages)
      : response.messages;

    // Only inspect this invocation's output, not an earlier textual preamble
    // already in the accumulated assistant response. Empty/analysis-only model
    // turns need recovery, not a false successful final answer.
    const priorUi = originalMessages.at(-1);
    const freshUiEvidence = observeNewUiStepEvidence(
      priorUi?.role === "assistant" && priorUi.id === responseMessage.id
        ? priorUi.parts
        : [],
      responseMessage.parts,
    );
    const hasCompletedTextReply =
      freshUiEvidence.visibleText ||
      [...streamedTextById.values()].some((text) => text.trim().length > 0) ||
      safeResponseMessages.some(
        (message) =>
          message.role === "assistant" &&
          (typeof message.content === "string"
            ? message.content.trim().length > 0
            : Array.isArray(message.content) &&
              message.content.some(
                (part) => part.type === "text" && part.text.trim().length > 0,
              )),
      );
    const safeToRetryEmptyStep = canRetryInterruptedStep({
      visibleText: hasCompletedTextReply,
      toolStarted:
        freshUiEvidence.toolStarted ||
        liveStepToolParts.size > 0 ||
        safeResponseMessages.some(
          (message) =>
            message.role === "tool" ||
            (message.role === "assistant" &&
              Array.isArray(message.content) &&
              message.content.some((part) => part.type === "tool-call")),
        ),
    });
    const emptyModelStop = finishReason === "stop" && safeToRetryEmptyStep;
    // OpenAI-compatible providers can send [DONE] after reasoning only,
    // omitting finish_reason. The SDK reports other/undefined rather than
    // an error. Only a fully observed, current-invocation empty result may
    // enter the existing bounded no-output recovery path.
    const emptyMissingTerminalReason =
      finishReason === "other" &&
      rawFinishReason == null &&
      stepFinishReasons.at(-1)?.rawFinishReason == null &&
      steps.at(-1)?.finishReason === "other" &&
      steps.at(-1)?.rawFinishReason == null &&
      steps.every(
        (receipt) =>
          receipt.toolCalls?.length === 0 && receipt.toolResults?.length === 0,
      ) &&
      currentInvocationFinishReason === "other" &&
      stepFinishedThisInvocation &&
      !stepMetadataUnconfirmed &&
      !reviewSubmissionMetadataReconstructed &&
      !streamWriteFailed &&
      !observedInvocationToolActivity &&
      reviewSubmissionAttestations.length === 0 &&
      !reviewSubmissionAttestationUnsafe &&
      providerExecutedToolCallIds.size === 0 &&
      !hasUnsettledToolParts(priorUi?.parts ?? []) &&
      !hasUnsettledToolParts(responseMessage.parts) &&
      safeToRetryEmptyStep;

    if (
      !abortController.signal.aborted &&
      !creditExhausted &&
      !windowExhausted &&
      !turnSpendCapped &&
      !requiredUsageUnverified &&
      safeToRetryEmptyStep &&
      (inStreamErrorText !== undefined ||
        finishReason === "error" ||
        emptyModelStop ||
        emptyMissingTerminalReason)
    ) {
      phaseClock.mark("persist_result");
      stepDiagnostics.mark("persist_result");
      const shouldPersistErrorCheckpoint = responseMessage.parts.length > 0;
      await Promise.all([
        Promise.allSettled(pendingDebits),
        shouldPersistErrorCheckpoint
          ? persistAssistantMessageInternal(
              chatId,
              responseMessage,
              workflowRunId,
            )
          : Promise.resolve(),
      ]);
      const recoverableErrorText =
        inStreamErrorText ??
        (emptyModelStop || emptyMissingTerminalReason
          ? "No output generated by provider"
          : `Model step ended with finishReason=${finishReason}`);
      return capturePhaseTiming({
        responseMessage,
        responseMessages: safeResponseMessages,
        ...(injectedSteeringMessage ? { injectedSteeringMessage } : {}),
        finishReason: "error" as FinishReason,
        rawFinishReason,
        stepUsage: rawStepUsageIncludesExisting ? lastStepUsage : stepUsage,
        stepCost: stepsCost,
        stepWasAborted: false,
        checkpointPersisted: shouldPersistErrorCheckpoint,
        recoverableStepError: recoverableErrorText,
        ...(resolvedToolSandboxState ? { resolvedToolSandboxState } : {}),
        recoveryAction: "sanitize" as const,
        failedDebits: failedDebits.length > 0 ? failedDebits : undefined,
        remainingBalanceCents,
        remainingWindowBudgetCents,
        billedTurnSpendMicros,
        creditExhausted,
        windowExhausted,
        turnSpendCapped,
        stepTiming: buildStepTiming(
          stepNumber,
          stepStartedAt,
          stepFinishedAt,
          "error",
          rawFinishReason,
        ),
      });
    }

    // Fold durable mid-turn assistant checkpointing and post-step cancellation
    // check into the end of `runAgentStep` in parallel with debit flushes,
    // eliminating 2 separate `"use step"` calls (6 Workflow Events) per LLM step.
    phaseClock.mark("persist_result");
    stepDiagnostics.mark("persist_result");
    const [postStepCancelled] = await Promise.all([
      abortController.signal.aborted
        ? Promise.resolve(true)
        : checkChatCancelledInternal(chatId, workflowRunId),
      Promise.allSettled(pendingDebits),
      persistAssistantMessageInternal(chatId, responseMessage, workflowRunId),
    ]);

    creditExhausted ||= stopMonitor.reason === "credit";
    windowExhausted ||= stopMonitor.reason === "window";
    return capturePhaseTiming({
      responseMessage,
      responseMessages: safeResponseMessages,
      ...projectReviewSubmissionBoundary({
        enabled:
          agentOptions.unattendedPromptMode === "pr_review" &&
          !abortController.signal.aborted &&
          !postStepCancelled,
        parts: responseMessage.parts,
        previousParts:
          priorUi?.role === "assistant" && priorUi.id === responseMessage.id
            ? priorUi.parts
            : [],
        responseMessages: safeResponseMessages,
        attestations: reviewSubmissionAttestations,
        attestationUnsafe: reviewSubmissionAttestationUnsafe,
        providerExecutedToolCallIds,
        redact: stepSecretRedactor?.hasSecrets()
          ? (value) => stepSecretRedactor!.redactUnknown(value)
          : undefined,
        finishReason,
        metadataReconstructed: reviewSubmissionMetadataReconstructed,
        ...(reviewSubmissionMetadataReconstructed
          ? {
              recoveredOriginalFinishReason:
                currentInvocationFinishReason ?? "unconfirmed",
            }
          : {}),
      }),
      ...(resolvedToolSandboxState ? { resolvedToolSandboxState } : {}),
      ...(workspaceCapacityBlocked ? { workspaceCapacityBlocked } : {}),
      ...(workspaceRecoveryBlocked ? { workspaceRecoveryBlocked } : {}),
      ...(preparedContextFingerprint ? { preparedContextFingerprint } : {}),
      ...(usedContinuationCandidate ? { usedContinuationCandidate: true } : {}),
      ...(injectedSteeringMessage ? { injectedSteeringMessage } : {}),
      finishReason,
      rawFinishReason,
      stepUsage: rawStepUsageIncludesExisting ? lastStepUsage : stepUsage,
      stepCost: stepsCost,
      ...(requiredUsageUnverified
        ? { requiredUsageUnverified: true as const }
        : {}),
      stepWasAborted: abortController.signal.aborted || postStepCancelled,
      checkpointPersisted: true,
      postStepCancellationChecked: true,
      failedDebits: failedDebits.length > 0 ? failedDebits : undefined,
      remainingBalanceCents,
      remainingWindowBudgetCents,
      billedTurnSpendMicros,
      creditExhausted,
      windowExhausted,
      turnSpendCapped,
      stepTiming: buildStepTiming(
        stepNumber,
        stepStartedAt,
        stepFinishedAt,
        finishReason,
        rawFinishReason,
      ),
    });
  } catch (error) {
    phaseClock.mark("recover_error");
    stepDiagnostics.mark("recover_error");
    // No stale timer or asynchronous DB save may outlive the step's
    // recovery/abort snapshot. This also flushes the last pending live tail.
    await midStepCheckpointWriter?.close();
    const stepFinishedAt = new Date();

    // A formatter/onFinish failure can interrupt iteration after the raw API
    // error was recorded. Restore that cause, never the later no-output error.
    const stepError =
      rawTopLevelStreamError !== undefined &&
      (!abortController.signal.aborted ||
        terminalProvider(rawTopLevelStreamError))
        ? rawTopLevelStreamError
        : error;
    const abortLike = isAbortError(stepError);
    const { checkChatCancelledInternal: checkCancellation } =
      await import("./chat-batch-steps");
    const abortDisposition = classifyProviderAbort({
      controllerAborted: abortController.signal.aborted,
      errorAbortLike: abortLike,
      verifiedCancelled:
        abortLike && !abortController.signal.aborted
          ? await checkCancellation(chatId, workflowRunId)
          : false,
    });
    if (abortDisposition === "stop") {
      creditExhausted ||= stopMonitor.reason === "credit";
      windowExhausted ||= stopMonitor.reason === "window";
      const abortedFinishReason: FinishReason = "stop";
      // Deliberately `withoutUndefined`: this branch sets optional fields to
      // `undefined` explicitly, and an `undefined` step return value cannot
      // be persisted by the Workflow SDK. Preserve any partial responseMessage
      // that finished assembling before the abort signal fired.
      const abortedResponseMessage = responseMessage
        ? {
            ...responseMessage,
            metadata: withModelMetadata(
              responseMessage.metadata,
              selectedModelId,
              modelId,
            ),
          }
        : undefined;
      await Promise.all([
        Promise.allSettled(pendingDebits),
        abortedResponseMessage && abortedResponseMessage.parts.length > 0
          ? persistAssistantMessageInternal(
              chatId,
              abortedResponseMessage,
              workflowRunId,
            )
          : Promise.resolve(),
      ]);
      return capturePhaseTiming({
        responseMessage: abortedResponseMessage,
        responseMessages: [],
        ...(injectedSteeringMessage ? { injectedSteeringMessage } : {}),
        finishReason: abortedFinishReason,
        rawFinishReason: undefined,
        stepUsage: lastStepUsage,
        stepCost: lastStepCost,
        stepWasAborted: true,
        checkpointPersisted: true,
        postStepCancellationChecked: true,
        failedDebits: failedDebits.length > 0 ? failedDebits : undefined,
        remainingBalanceCents,
        remainingWindowBudgetCents,
        billedTurnSpendMicros,
        creditExhausted,
        windowExhausted,
        turnSpendCapped,
        stepTiming: buildStepTiming(
          stepNumber,
          stepStartedAt,
          stepFinishedAt,
          abortedFinishReason,
        ),
      });
    }

    // Persist any assistant text/parts already streamed to the client before
    // recovering or rethrowing, so a page reload never loses the streamed reply.
    let partialMessage: WebAgentUIMessage | undefined;
    try {
      const priorAssistantMsg = originalMessages.at(-1);
      const priorParts: WebAgentUIMessage["parts"] =
        priorAssistantMsg?.role === "assistant" &&
        Array.isArray(priorAssistantMsg.parts)
          ? [...priorAssistantMsg.parts]
          : [];
      const combinedStreamedText = streamedTextOrder
        .map((id) => streamedTextById.get(id) ?? "")
        .join("")
        .trim();
      const combinedStreamedReasoning = streamedReasoningOrder
        .map((id) => streamedReasoningById.get(id) ?? "")
        .join("")
        .trim();
      const liveTools = liveStepToolOrder
        .map((id) => liveStepToolParts.get(id))
        .filter(
          (p): p is WebAgentUIMessage["parts"][number] => p !== undefined,
        );
      const hasNewStepOutput =
        combinedStreamedReasoning.length > 0 ||
        combinedStreamedText.length > 0 ||
        liveTools.length > 0;
      const fallbackParts: WebAgentUIMessage["parts"] = [
        ...priorParts,
        ...(hasNewStepOutput &&
        (hasEmittedStepStartInInvocation || priorParts.length > 0)
          ? [{ type: "step-start" as const }]
          : []),
        ...(combinedStreamedReasoning.length > 0
          ? streamedReasoningOrder
              .map((id) => streamedReasoningById.get(id) ?? "")
              .filter((text) => text.length > 0)
              .map((text) => ({ type: "reasoning" as const, text }))
          : []),
        ...(combinedStreamedText.length > 0
          ? streamedTextOrder
              .map((id) => streamedTextById.get(id) ?? "")
              .filter((text) => text.length > 0)
              .map((text) => ({ type: "text" as const, text }))
          : []),
        ...liveTools,
      ];
      const partialParts =
        responseMessage &&
        Array.isArray(responseMessage.parts) &&
        responseMessage.parts.length > 0
          ? responseMessage.parts
          : fallbackParts;
      if (partialParts.length > 0) {
        const baseMeta = withModelMetadata(
          responseMessage?.metadata,
          selectedModelId,
          modelId,
        );
        partialMessage = {
          id: messageId,
          role: "assistant",
          parts: partialParts,
          metadata: {
            ...baseMeta,
            ...(totalMessageUsage ? { totalMessageUsage } : {}),
            ...(lastStepUsage ? { lastStepUsage } : {}),
            ...(totalMessageCost !== undefined ? { totalMessageCost } : {}),
            ...(lastStepCost !== undefined ? { lastStepCost } : {}),
            ...(requiredUsageUnverified
              ? { usageCostUnverified: true as const }
              : {}),
          },
        };
        if (stepSecretRedactor?.hasSecrets()) {
          partialMessage = stepSecretRedactor.redactUnknown(partialMessage);
        }
        await persistAssistantMessageInternal(
          chatId,
          partialMessage,
          workflowRunId,
        );
      }
    } catch {
      // Best-effort checkpoint; never mask the original step error.
    }

    const lastRecordedFinishReason = stepFinishReasons.at(-1)?.finishReason;
    const priorUi = originalMessages.at(-1);
    const freshPartialEvidence = observeNewUiStepEvidence(
      priorUi?.role === "assistant" && priorUi.id === messageId
        ? priorUi.parts
        : [],
      partialMessage?.parts ?? [],
    );
    const hasVisiblePartialText =
      freshPartialEvidence.visibleText ||
      [...streamedTextById.values()].some((text) => text.trim().length > 0);
    const mayHaveExecutedTool =
      freshPartialEvidence.toolStarted || liveStepToolParts.size > 0;
    const maySafelyRetry =
      !requiredUsageUnverified &&
      !stepMetadataUnconfirmed &&
      canRetryInterruptedStep({
        visibleText: hasVisiblePartialText,
        toolStarted: mayHaveExecutedTool,
      });
    const reconstructedPartial = reconstructStepModelMessages({
      streamedTextOrder,
      streamedTextById,
      liveStepToolOrder,
      liveStepToolParts,
    });
    if (workspaceCapacityBlocked || workspaceRecoveryBlocked) {
      await Promise.allSettled(pendingDebits);
      return capturePhaseTiming({
        responseMessage: partialMessage,
        responseMessages: reconstructedPartial.messages,
        ...(workspaceCapacityBlocked ? { workspaceCapacityBlocked } : {}),
        ...(workspaceRecoveryBlocked ? { workspaceRecoveryBlocked } : {}),
        ...(resolvedToolSandboxState ? { resolvedToolSandboxState } : {}),
        finishReason: "error" as FinishReason,
        stepUsage: lastStepUsage,
        stepCost: lastStepCost,
        stepWasAborted: abortController.signal.aborted,
        checkpointPersisted: Boolean(partialMessage),
        failedDebits: failedDebits.length > 0 ? failedDebits : undefined,
        remainingBalanceCents,
        remainingWindowBudgetCents,
        billedTurnSpendMicros,
        creditExhausted,
        windowExhausted,
        turnSpendCapped,
        stepTiming: buildStepTiming(
          stepNumber,
          stepStartedAt,
          stepFinishedAt,
          "error",
        ),
      });
    }
    if (
      partialMessage &&
      lastRecordedFinishReason &&
      canRecoverCompletedStep({
        metadataUnconfirmed: stepMetadataUnconfirmed,
        stepFinished: stepFinishedThisInvocation,
        inStreamError: Boolean(inStreamErrorText),
        rawStreamError: rawTopLevelStreamError !== undefined,
        finishReason: lastRecordedFinishReason,
        visibleText: hasVisiblePartialText,
        mayHaveExecutedTool,
        completedToolCount: reconstructedPartial.completedToolCount,
        liveToolCount: liveStepToolParts.size,
      })
    ) {
      const { checkChatCancelledInternal } = await import("./chat-batch-steps");
      const [, postStepCancelled] = await Promise.all([
        Promise.allSettled(pendingDebits),
        abortController.signal.aborted
          ? Promise.resolve(true)
          : checkChatCancelledInternal(chatId, workflowRunId),
      ]);
      const reconstructed = reconstructedPartial;
      const recoveredFinishReason: FinishReason =
        lastRecordedFinishReason === "tool-calls" &&
        reconstructed.completedToolCount > 0
          ? "tool-calls"
          : "stop";
      const safeReconstructedMessages = stepSecretRedactor?.hasSecrets()
        ? stepSecretRedactor.redactUnknown(reconstructed.messages)
        : reconstructed.messages;
      if (lastRecordedFinishReason === "other") {
        const diagnostic = buildOtherFinishDiagnostic({
          workflowRunId,
          selectedModelId,
          modelId,
          modelCatalog: modelCostCatalog,
          finishReason: lastRecordedFinishReason,
          rawFinishReason: stepFinishReasons.at(-1)?.rawFinishReason,
          stepUsage: lastStepUsage,
          steps: [],
          phase: "completed-step-recovery",
          invocationFinishReason: currentInvocationFinishReason,
          recoveredFinishReason,
          metadataReconstructed: true,
          metadataUnconfirmed: stepMetadataUnconfirmed,
          stepFinished: stepFinishedThisInvocation,
          streamOutputObserved: didWriteOutputToWritable,
          streamWriteFailed,
          liveToolCount: liveStepToolParts.size,
          completedToolCount: reconstructed.completedToolCount,
          providerQuotaExhausted: false,
        });
        console.warn(
          `[workflow] Agent step recovered after reason 'other':\n${JSON.stringify(diagnostic)}`,
        );
      }
      return capturePhaseTiming({
        responseMessage: partialMessage,
        responseMessages: safeReconstructedMessages,
        ...projectReviewSubmissionBoundary({
          enabled:
            agentOptions.unattendedPromptMode === "pr_review" &&
            !abortController.signal.aborted &&
            !postStepCancelled,
          parts: partialMessage.parts,
          previousParts:
            priorUi?.role === "assistant" && priorUi.id === messageId
              ? priorUi.parts
              : [],
          responseMessages: safeReconstructedMessages,
          attestations: reviewSubmissionAttestations,
          attestationUnsafe: reviewSubmissionAttestationUnsafe,
          providerExecutedToolCallIds,
          redact: stepSecretRedactor?.hasSecrets()
            ? (value) => stepSecretRedactor!.redactUnknown(value)
            : undefined,
          finishReason: recoveredFinishReason,
          metadataReconstructed: true,
          recoveredOriginalFinishReason:
            currentInvocationFinishReason ?? "unconfirmed",
        }),
        ...(resolvedToolSandboxState ? { resolvedToolSandboxState } : {}),
        ...(workspaceCapacityBlocked ? { workspaceCapacityBlocked } : {}),
        ...(workspaceRecoveryBlocked ? { workspaceRecoveryBlocked } : {}),
        ...(injectedSteeringMessage ? { injectedSteeringMessage } : {}),
        finishReason: recoveredFinishReason,
        rawFinishReason: stepFinishReasons.at(-1)?.rawFinishReason,
        stepUsage: lastStepUsage,
        stepCost: lastStepCost,
        ...(requiredUsageUnverified
          ? { requiredUsageUnverified: true as const }
          : {}),
        stepWasAborted: abortController.signal.aborted || postStepCancelled,
        checkpointPersisted: true,
        postStepCancellationChecked: true,
        failedDebits: failedDebits.length > 0 ? failedDebits : undefined,
        remainingBalanceCents,
        remainingWindowBudgetCents,
        billedTurnSpendMicros,
        creditExhausted,
        windowExhausted,
        turnSpendCapped,
        stepTiming: buildStepTiming(
          stepNumber,
          stepStartedAt,
          stepFinishedAt,
          recoveredFinishReason,
        ),
      });
    }

    const providerError = findProviderApiError(stepError);
    const errorWithStepTiming =
      abortDisposition === "provider_interruption"
        ? new Error(
            "Provider stream interrupted unexpectedly; network connection closed",
          )
        : (providerError ??
          (stepError instanceof Error
            ? stepError
            : new Error(String(stepError))));
    if (stepSecretRedactor?.hasSecrets() && errorWithStepTiming.message) {
      errorWithStepTiming.message = stepSecretRedactor.redact(
        errorWithStepTiming.message,
      );
    }
    returnedTiming = buildStepTiming(
      stepNumber,
      stepStartedAt,
      stepFinishedAt,
      "error",
      errorWithStepTiming.name,
    );
    Object.assign(errorWithStepTiming, { stepTiming: returnedTiming });

    const errorCategory = classifyChatError(errorWithStepTiming);
    // Preserve the SDK retry exhaustion envelope before the underlying
    // provider error is unwrapped for status/timing and safe UI reporting.
    const exhaustedRequestIds =
      abortDisposition !== "provider_interruption"
        ? exhaustedGatewaySdkRequestIds(stepError)
        : null;
    const circuitRequestIds =
      abortDisposition !== "provider_interruption"
        ? circuitExhaustion(stepError)
        : null;
    const terminalProviderError =
      circuitRequestIds !== null ||
      exhaustedRequestIds !== null ||
      isTerminalProviderApiError(errorWithStepTiming);
    const recoveryAction = terminalProviderError
      ? undefined
      : errorCategory === "context_overflow"
        ? ("compact" as const)
        : errorCategory === "invalid_prompt"
          ? ("sanitize" as const)
          : undefined;

    if (
      maySafelyRetry &&
      !terminalProviderError &&
      (recoveryAction !== undefined ||
        isRecoverableStepError(errorWithStepTiming) ||
        isWorkflowStepAutoRecoverable(errorWithStepTiming))
    ) {
      await Promise.allSettled(pendingDebits);
      return capturePhaseTiming({
        responseMessage: partialMessage,
        responseMessages: [],
        ...(injectedSteeringMessage ? { injectedSteeringMessage } : {}),
        finishReason: "error" as FinishReason,
        rawFinishReason: undefined,
        stepUsage: lastStepUsage,
        stepCost: lastStepCost,
        stepWasAborted: abortController.signal.aborted,
        checkpointPersisted: Boolean(partialMessage),
        recoverableStepError:
          errorCategory === "no_output"
            ? "No output generated by provider"
            : errorWithStepTiming.message,
        ...(recoveryAction ? { recoveryAction } : {}),
        ...(resolvedToolSandboxState ? { resolvedToolSandboxState } : {}),
        failedDebits: failedDebits.length > 0 ? failedDebits : undefined,
        remainingBalanceCents,
        remainingWindowBudgetCents,
        billedTurnSpendMicros,
        creditExhausted,
        windowExhausted,
        turnSpendCapped,
        stepTiming: buildStepTiming(
          stepNumber,
          stepStartedAt,
          stepFinishedAt,
          "error",
          errorWithStepTiming.name,
        ),
      });
    }

    // Use `FatalError` only for genuinely unrecoverable terminal errors.
    if (terminalProviderError || didWriteOutputToWritable || !maySafelyRetry) {
      if (circuitRequestIds) {
        console.warn(
          "[workflow] Gateway circuit unavailable after SDK retries",
          {
            statusCode: 503,
            gatewayRequestIds: circuitRequestIds,
          },
        );
        const fatalError = new FatalError(
          "Provider HTTP 503: Gateway temporarily unavailable after retrying.",
        );
        Object.assign(fatalError, {
          stepTiming: (errorWithStepTiming as { stepTiming?: unknown })
            .stepTiming,
          statusCode: 503,
        });
        throw fatalError;
      }
      if (exhaustedRequestIds) {
        // Never attach the raw SDK/provider error as a durable cause. It
        // contains the request body, response body and private headers.
        console.warn("[workflow] Gateway compatible routes exhausted", {
          statusCode: 502,
          gatewayRequestIds: exhaustedRequestIds,
        });
        const fatalError = new FatalError(
          "Provider HTTP 502: All compatible upstream routes failed.",
        );
        Object.assign(fatalError, {
          stepTiming: (errorWithStepTiming as { stepTiming?: unknown })
            .stepTiming,
          statusCode: 502,
        });
        throw fatalError;
      }
      const hasStructuredInvalidRequest =
        isApiCallErrorLike(errorWithStepTiming) &&
        errorWithStepTiming.statusCode === 400 &&
        isObjectRecord(errorWithStepTiming.data) &&
        isObjectRecord(errorWithStepTiming.data.error) &&
        errorWithStepTiming.data.error.type === "invalid_request_error";
      const fatalMessage =
        hasStructuredInvalidRequest &&
        recoveryAction === undefined &&
        !errorWithStepTiming.message
          .toLowerCase()
          .includes("invalid_request_error")
          ? `invalid_request_error: ${errorWithStepTiming.message}`
          : errorWithStepTiming.message;
      const fatalError = new FatalError(
        providerError?.statusCode !== undefined
          ? `Provider HTTP ${providerError.statusCode}: ${fatalMessage}`
          : fatalMessage,
      );
      Object.assign(fatalError, {
        stepTiming: (errorWithStepTiming as { stepTiming?: unknown })
          .stepTiming,
        cause: errorWithStepTiming,
        ...(providerError?.statusCode !== undefined
          ? { statusCode: providerError.statusCode }
          : {}),
      });
      throw fatalError;
    }

    throw errorWithStepTiming;
  } finally {
    try {
      phaseClock.mark("cleanup_checkpoint");
      stepDiagnostics.mark("cleanup_checkpoint");
      await midStepCheckpointWriter?.close();
      phaseClock.mark("cleanup_stream");
      stepDiagnostics.mark("cleanup_stream");
      try {
        const activeWriter = coalescingWriter;
        if (activeWriter) {
          if (
            hasEmittedStepStartInInvocation &&
            !hasEmittedFinishStepInInvocation &&
            !streamWriteFailed
          ) {
            activeWriter.write({ type: "finish-step" });
            await waitWithinDeadline(() => activeWriter.flush(), 5_000);
          } else {
            await waitWithinDeadline(() => activeWriter.waitForIdle(), 5_000);
          }
        }
      } catch {
        // Ignore drain errors during cleanup
      }
      try {
        streamWriter?.releaseLock();
      } catch {
        // Ignore lock release errors
      }
      clearInterval(billingHeartbeat);
      stopMonitor.stop();
      phaseClock.mark("cleanup_dependencies");
      stepDiagnostics.mark("cleanup_dependencies");
      await Promise.allSettled([
        Promise.allSettled(pendingDebits),
        mcpToolSet
          ? import("@/lib/chat/bounded-step-cleanup").then(
              ({ settleBestEffortWithin }) =>
                settleBestEffortWithin(() => mcpToolSet!.close(), 5_000),
            )
          : Promise.resolve(),
        stopMonitor.done,
        usedSecretNames.size > 0
          ? import("@/lib/db/secrets")
              .then((m) =>
                m.recordUserSecretsUsed(userId, [...usedSecretNames]),
              )
              .catch(() => {})
          : Promise.resolve(),
        triggeredPluginSlugs.size > 0
          ? import("@/lib/db/plugins")
              .then((m) =>
                m.recordUserPluginsTriggered(userId, [...triggeredPluginSlugs]),
              )
              .catch(() => {})
          : Promise.resolve(),
      ]);
    } finally {
      stepDiagnostics.stop();
      if (returnedTiming) returnedTiming.phaseTiming = phaseClock.finish();
    }
  }
};

// The model step includes external tool execution. Workflows must not
// automatically replay a lost result or arbitrary thrown exception; safe
// provider retries are explicit, bounded recoverable results above.
runAgentStep.maxRetries = 0;

// Terminal failure telemetry must run in a durable Node step, not in the
// workflow VM (which cannot load Postgres or other Node-only modules).
async function recordTerminalWorkflowTelemetryStep(
  snapshot: WorkflowTelemetrySnapshot,
): Promise<boolean> {
  "use step";

  try {
    const { recordWorkflowRunTelemetry } =
      await import("@/lib/db/workflow-telemetry");
    await recordWorkflowRunTelemetry(snapshot);
    return true;
  } catch (error) {
    console.warn("[workflow] Best-effort terminal telemetry failed:", error);
    return false;
  }
}

async function getPersistedAssistantMessageStep(
  chatId: string,
  messageId: string,
): Promise<WebAgentUIMessage | null> {
  "use step";

  try {
    const { getChatMessageByIdForChat } = await import("@/lib/db/sessions");
    const match = await getChatMessageByIdForChat(messageId, chatId);
    if (!match || match.role !== "assistant") return null;
    const normalized = normalizeStoredChatMessage(match);
    if (normalized.parts.length === 0) return null;
    return withoutUndefined({
      ...normalized,
      id: match.id,
      role: "assistant" as const,
    });
  } catch {
    return null;
  }
}

async function setChatRunStatusStep(
  chatId: string,
  status: "running" | "sleeping",
  workflowRunId?: string,
): Promise<void> {
  "use step";
  try {
    const { setChatRunStatus } = await import("@/lib/db/sessions");
    await setChatRunStatus(
      chatId,
      status,
      workflowRunId ? { onlyIfActiveStreamId: workflowRunId } : undefined,
    );
  } catch {
    // Best-effort status update
  }
}

async function checkChatCancelledStep(
  chatId: string,
  workflowRunId: string,
): Promise<boolean> {
  "use step";

  const { checkChatCancelledInternal } = await import("./chat-batch-steps");
  return checkChatCancelledInternal(chatId, workflowRunId);
}

function startStopMonitor(
  runId: string,
  abortController: AbortController,
  userId: string,
  chatId: string,
  enforceCreditBlock: boolean,
) {
  let shouldStop = false;
  let reason: MonitorStopReason | null = null;
  const monitorStopController = new AbortController();

  const done = (async () => {
    const run = getRun(runId);
    // Use the server-verified model-runtime entitlement instead of a second
    // fallible role lookup that can degrade an admin into a free user.
    const { getChatById } = await import("@/lib/db/sessions");

    const withMonitorTimeout = <T>(
      operation: () => Promise<T>,
    ): Promise<T | undefined> =>
      waitWithinDeadline(operation, 4_000, monitorStopController.signal);

    while (!shouldStop && !abortController.signal.aborted) {
      // 1. Cooperative DB Check: Check if user stopped this chat via Stop button
      // or a newer workflow run took ownership of activeStreamId. Never abort
      // merely because activeStreamId is null/undefined (e.g. when
      // claimActiveStream degraded gracefully on a transient DB blip).
      try {
        const chat = await withMonitorTimeout(() =>
          getChatById(chatId, { runControlOnly: true }),
        );
        if (shouldStop || abortController.signal.aborted) return;
        if (
          chat &&
          (chat.status === "cancelled" ||
            (typeof chat.activeStreamId === "string" &&
              chat.activeStreamId !== runId))
        ) {
          console.warn(
            `[chat-workflow] Stop requested via DB for chat ${chatId} (status: ${chat.status}, activeStreamId: ${chat.activeStreamId}). Aborting step controller.`,
          );
          reason = chat.status === "cancelled" ? "cancelled" : "superseded";
          abortController.abort();
          const { releaseUserBillingTurn } =
            await import("@/lib/billing/credit-ledger");
          // Verified cancellation: dispatch the exact-run fenced release
          // even if normal agent cleanup has already stopped polling.
          await waitWithinDeadline(
            () => releaseUserBillingTurn(userId, runId),
            4_000,
          ).catch(() => {});
          return;
        }
      } catch {
        // Ignore transient DB poll errors
      }

      // 2. Cooperative Workflow Status Check
      let runStatus:
        | "pending"
        | "running"
        | "completed"
        | "failed"
        | "cancelled"
        | undefined;

      try {
        runStatus = await withMonitorTimeout(() => run.status);
      } catch {
        // Continue loop even if run.status read fails
      }

      if (shouldStop || abortController.signal.aborted) return;
      if (runStatus === "cancelled") {
        reason = "cancelled";
        abortController.abort();
        // The post-finish step that normally releases the billing-turn
        // lock never runs for a cancelled run. Stopping a response
        // therefore left the user gated by their OWN dead run for the
        // full 15-minute staleness window -- reported as "you already
        // have another chat generating" while nothing was running, which
        // is exactly what the owner hit on 2026-09-26.
        const { releaseUserBillingTurn } =
          await import("@/lib/billing/credit-ledger");
        // Verified cancellation: dispatch the exact-run fenced release
        // even if normal agent cleanup has already stopped polling.
        await waitWithinDeadline(
          () => releaseUserBillingTurn(userId, runId),
          4_000,
        ).catch(() => {});
        return;
      }

      if (shouldMonitorPlanLimits(enforceCreditBlock)) {
        try {
          const {
            getUserBillingState,
            getUsageWindowTotals,
            getUserCreditBreakdown,
          } = await import("@/lib/billing/credit-ledger");
          const { getPlanDefinition, findExceededUsageWindow } =
            await import("@/lib/billing/plans");
          const liveBilling = await withMonitorTimeout(() =>
            getUserBillingState(userId),
          );
          // A timed out lookup does not prove the user is free or out of credit.
          if (liveBilling !== undefined) {
            let freeGateEnabled: boolean | undefined;
            if (!liveBilling || liveBilling.plan === "free") {
              const { getFreeTierGateStatus } =
                await import("@/lib/db/platform-settings");
              freeGateEnabled = (
                await withMonitorTimeout(() => getFreeTierGateStatus())
              )?.enabled;
            }
            let exceededWindow: boolean | undefined;
            let purchasedCreditCents: number | undefined;
            const liveWindows = getPlanDefinition(
              liveBilling?.plan,
            ).usageWindows;
            if (liveWindows) {
              const [totals, breakdown] = await Promise.all([
                withMonitorTimeout(() => getUsageWindowTotals(userId)),
                withMonitorTimeout(() => getUserCreditBreakdown(userId)),
              ]);
              if (totals && breakdown) {
                exceededWindow =
                  findExceededUsageWindow(totals, liveWindows) !== null;
                purchasedCreditCents = breakdown.purchasedCreditCents;
              }
            }
            const stopReason = getBillingMonitorStopReason({
              enforceCreditBlock,
              creditBalanceCents: liveBilling?.creditBalanceCents,
              freeGateEnabled,
              exceededWindow,
              purchasedCreditCents,
            });
            if (stopReason && !shouldStop) {
              reason = stopReason;
              abortController.abort();
              return;
            }
          }
        } catch {
          // Transient entitlement/usage reads are not proof of exhaustion.
        }
      }

      await delay(1000, monitorStopController.signal);
    }
  })();

  return {
    get reason() {
      return reason;
    },
    stop() {
      shouldStop = true;
      monitorStopController.abort();
    },
    done,
  };
}

function createAbortError(): Error {
  return Object.assign(new Error("The operation was aborted"), {
    name: "AbortError",
  });
}

function delayAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbortError(error: unknown, depth = 0): boolean {
  if (!(error instanceof Error) || depth > 5) {
    return false;
  }
  if (
    error.name === "AbortError" ||
    error.name === "ResponseAborted" ||
    error.name === "APIUserAbortError"
  ) {
    return true;
  }
  if ("cause" in error && error.cause !== undefined && error.cause !== error) {
    return isAbortError(error.cause, depth + 1);
  }
  return false;
}

async function sendSetupBlockedNotice(
  writable: Writable,
  notice: string,
  code: NonNullable<WebAgentUIMessage["metadata"]>["turnErrorCode"],
  hasPriorParts: boolean,
  receipt: SyntheticTerminalTextReceipt | null,
) {
  "use step";
  const writer = writable.getWriter();
  try {
    await writer.write({
      type: "message-metadata",
      messageMetadata: {
        turnErrorCode: code,
        syntheticTerminalText: receipt,
        ...(hasPriorParts ? { turnError: notice } : {}),
      },
    });
    if (!hasPriorParts) {
      const id = "setup-error";
      await writer.write({
        type: "text-start",
        id,
        ...(receipt
          ? { providerMetadata: syntheticTerminalProviderMetadata(receipt) }
          : {}),
      });
      await writer.write({ type: "text-delta", id, delta: notice });
      await writer.write({ type: "text-end", id });
    }
  } finally {
    writer.releaseLock();
  }
}

async function sendStepBudgetNotice(
  writable: Writable,
  notice: string,
  needsText: boolean,
  receipt: SyntheticTerminalTextReceipt | null = null,
) {
  "use step";
  const writer = writable.getWriter();
  try {
    await writer.write({
      type: "message-metadata",
      messageMetadata: { turnError: notice, syntheticTerminalText: receipt },
    });
    if (needsText) {
      const id = "step-budget-error";
      await writer.write({
        type: "text-start",
        id,
        ...(receipt
          ? { providerMetadata: syntheticTerminalProviderMetadata(receipt) }
          : {}),
      });
      await writer.write({ type: "text-delta", id, delta: notice });
      await writer.write({ type: "text-end", id });
    }
  } finally {
    writer.releaseLock();
  }
}

async function sendTextMessage(
  writable: Writable,
  id: string,
  text: string,
  receipt: SyntheticTerminalTextReceipt | null = null,
) {
  "use step";
  const writer = writable.getWriter();
  try {
    if (receipt)
      await writer.write({
        type: "message-metadata",
        messageMetadata: { turnError: text, syntheticTerminalText: receipt },
      });
    await writer.write({
      type: "text-start",
      id,
      ...(receipt
        ? { providerMetadata: syntheticTerminalProviderMetadata(receipt) }
        : {}),
    });
    await writer.write({ type: "text-delta", id, delta: text });
    await writer.write({ type: "text-end", id });
  } finally {
    writer.releaseLock();
  }
}

const MAX_SUBAGENT_HISTORY_ENTRIES_PER_SESSION = 12;
const MAX_SUBAGENT_SESSIONS_IN_HISTORY = 8;

/** Preserve insertion order for the eight-session LRU, including integer-like
 * session IDs. Entries are replaced on update, never mutated. */
export function collectSubagentMessageHistory(
  messages: readonly WebAgentUIMessage[],
  prefix?: ReadonlyMap<string, unknown[]>,
): ReadonlyMap<string, unknown[]> {
  const history = new Map(prefix);
  for (const msg of messages) {
    if (msg.role !== "assistant" || !Array.isArray(msg.parts)) continue;
    for (const part of msg.parts) {
      if (!isToolUIPart(part)) continue;
      const toolName = part.type.startsWith("tool-")
        ? part.type.slice(5)
        : undefined;
      if (toolName !== "task" || part.state !== "output-available") continue;
      const out = part.output as
        | { sessionId?: unknown; final?: unknown }
        | undefined;
      if (
        !out ||
        typeof out.sessionId !== "string" ||
        out.sessionId.length === 0 ||
        !Array.isArray(out.final) ||
        out.final.length === 0
      ) {
        continue;
      }
      const existing = history.get(out.sessionId) ?? [];
      if (history.has(out.sessionId)) {
        history.delete(out.sessionId);
      }
      const input =
        part.input && typeof part.input === "object"
          ? (part.input as { task?: unknown; instructions?: unknown })
          : undefined;
      const hasTaskPrompt =
        typeof input?.task === "string" ||
        typeof input?.instructions === "string";
      const promptMsg = hasTaskPrompt
        ? {
            role: "user",
            content:
              `Task: ${typeof input?.task === "string" ? input.task : ""}${
                typeof input?.instructions === "string" &&
                input.instructions.trim().length > 0
                  ? `\n\nInstructions:\n${input.instructions}`
                  : ""
              }`.trim(),
          }
        : undefined;
      const sanitizedFinal = withoutUndefined(out.final) as unknown[];
      const merged = [
        ...existing,
        ...(promptMsg && promptMsg.content.length > 0 ? [promptMsg] : []),
        ...sanitizedFinal,
      ];
      history.set(
        out.sessionId,
        merged.slice(-MAX_SUBAGENT_HISTORY_ENTRIES_PER_SESSION),
      );
      if (history.size > MAX_SUBAGENT_SESSIONS_IN_HISTORY) {
        const oldestKey = history.keys().next().value;
        if (oldestKey !== undefined) {
          history.delete(oldestKey);
        }
      }
    }
  }
  return history;
}

export function buildSubagentMessageHistory(
  messages: readonly WebAgentUIMessage[],
  prefix?: ReadonlyMap<string, unknown[]>,
): Record<string, unknown[]> {
  return Object.fromEntries(collectSubagentMessageHistory(messages, prefix));
}
