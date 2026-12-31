import type {
  DynamicToolUIPart,
  FinishReason,
  InferUITools,
  LanguageModelUsage,
  ToolUIPart,
  UIMessage,
} from "ai";
import type { webAgent } from "./config";
import type { GatewayRouteEvidence } from "@/lib/chat/sdk-step-receipt";
import type { ReviewSubmissionDiagnostic } from "@/lib/review/review-submission";

export type WebAgent = typeof webAgent;
export type WebAgentCallOptions = Parameters<
  WebAgent["generate"]
>["0"]["options"];

export type WebAgentStepFinishMetadata = {
  finishReason: FinishReason;
  rawFinishReason?: string;
};

export type WebAgentStepCostBreakdown = {
  /** 1-indexed step number within this assistant turn. */
  stepNumber: number;
  /** The model that actually produced this step (may differ from the requested modelId on fallback). */
  modelId?: string;
  finishReason: FinishReason;
  rawFinishReason?: string;
  usage?: LanguageModelUsage;
  /** Exact committed managed-Gateway route observation; absent if unverified. */
  gatewayRouteEvidence?: GatewayRouteEvidence;
  /** Gateway/catalog-estimated cost of this single step, in USD. */
  cost?: number;
  /** Cost is unresolved or a known lower bound, not a verified complete total. */
  usageCostUnverified?: true;
  /** Names of tools invoked during this step, if any (e.g. ["bash", "write"]). */
  toolCallNames?: string[];
  /** Output tokens per second measured during this step's pure post-TTFT decode window. */
  tps?: number | null;
  /** Time to first model output token in milliseconds. */
  ttftMs?: number | null;
  /** Pure LLM decode window duration in milliseconds (excludes TTFT and tool execution). */
  decodeMs?: number | null;
  /** Reliable post-first-chunk output tokens counted toward weighted turn decode throughput. */
  decodeTokens?: number;
  /** True when billed reasoningTokens were generated server-side without verbatim streaming. */
  includesHiddenReasoning?: boolean;
};

export type WebAgentMessageMetadata = {
  selectedModelId?: string;
  modelId?: string;
  lastStepUsage?: LanguageModelUsage;
  totalMessageUsage?: LanguageModelUsage;
  /** Gateway-reported cost of the most recent step, in USD. */
  lastStepCost?: number;
  /** Cumulative gateway-reported cost across every step of the message, in USD. */
  totalMessageCost?: number;
  /** Do not retrospectively price unresolved usage with a live model catalog. */
  usageCostUnverified?: true;
  lastStepFinishReason?: FinishReason;
  lastStepRawFinishReason?: string;
  stepFinishReasons?: WebAgentStepFinishMetadata[];
  /** Full per-step cost/usage breakdown for the "what made up this cost" dropdown. */
  stepBreakdown?: WebAgentStepCostBreakdown[];
  /** Weighted pure LLM decode speed in tokens per second (excludes TTFT & tool execution). */
  tps?: number | null;
  /** Step 1 user-perceived Time To First Token in milliseconds. */
  ttftMs?: number | null;
  /** Mean Time To First Token across all steps in this turn, in milliseconds. */
  avgTtftMs?: number | null;
  /** Cumulative Time To First Token / prefill wait across all steps in this turn, in milliseconds. */
  totalTtftMs?: number | null;
  /** Cumulative reliable pure decode duration across all steps in this turn, in milliseconds. */
  totalDecodeMs?: number | null;
  /**
   * True when the upstream model provider reported its own quota/capacity
   * as exhausted (e.g. a monthly token cap on the provider's side) but
   * returned it as ordinary 200 response content instead of an HTTP error.
   * See detectProviderQuotaExhaustion in workflows/chat.ts -- without this
   * flag that provider-side message would otherwise render verbatim as if
   * it were a real assistant answer.
   */
  providerQuotaExhausted?: boolean;
  /**
   * True when this turn was cut short mid-generation because the user's
   * credit balance hit zero (real-time per-step billing in
   * runAgentStep). Distinct from providerQuotaExhausted -- this is the
   * user's own account balance, not the upstream provider's. Drives the
   * "you're out of credit" notice in session-chat-content.tsx.
   */
  creditExhausted?: boolean;
  /** Stopped because an Entry-plan rolling usage window (5h/weekly/
   * monthly) filled mid-turn -- distinct from creditExhausted so the
   * client doesn't tell a user with balance to top up. */
  windowExhausted?: boolean;
  /**
   * True when this single turn's own cumulative cost crossed the
   * MAX_TURN_SPEND_CENTS circuit-breaker in app/workflows/chat.ts,
   * independent of the account's remaining balance (protects against a
   * runaway multi-tool-call loop burning most/all of a plan's credit in
   * one turn). Drives the "this response got expensive, stopped early"
   * notice in session-chat-content.tsx.
   */
  turnSpendCapped?: boolean;
  /**
   * True when this turn reached the 1-hour workflow duration ceiling
   * (MAX_WORKFLOW_TURN_DURATION_MS in app/workflows/chat.ts).
   */
  turnTimedOut?: boolean;
  /** Total elapsed wall-clock duration of this assistant turn in ms (across all segments). */
  turnDurationMs?: number;
  /**
   * Friendly error notice when a turn produced partial assistant output
   * (reasoning, tool calls, or prose) before failing mid-turn. Stored in
   * metadata rather than injected as a middle text part so partial output
   * and subsequent recovery steps are never split by an inline error string.
   */
  turnError?: string;
  /** Server-authored receipt for a compatibility text part appended on stop.
   * Null explicitly clears an older receipt when no text was appended. */
  syntheticTerminalText?: { id: string; text: string } | null;
  /** Fixed, non-content diagnostic for a rejected managed PR review. */
  reviewSubmissionDiagnostic?: ReviewSubmissionDiagnostic;
  /** Setup admission stop reason; temporary concurrency is not a hard credit gate. */
  turnErrorCode?:
    | "SETUP_BLOCKED"
    | "FREE_DAILY_LIMIT_REACHED"
    | "PLAN_BALANCE_EXHAUSTED"
    | "PLAN_WINDOW_LIMIT_REACHED"
    | "MODEL_PLAN_REQUIRED"
    | "FREE_TIER_TEMPORARILY_DISABLED"
    | "SANDBOX_LIMIT_REACHED"
    | "SANDBOX_CAPACITY_UNAVAILABLE"
    | "WORKSPACE_RECOVERY_REQUIRED"
    | "PER_SANDBOX_CONCURRENCY_REACHED"
    | "CHAT_RUN_CONCURRENCY_REACHED";
  /**
   * True for synthetic compaction confirmation messages persisted after manual
   * `/compact` so context usage drops immediately without inflating session
   * token/cost totals or sending the notice back into LLM history.
   */
  isCompactionNotice?: boolean;
  compactionMeta?: {
    preTokens: number;
    postTokens: number;
    focus?: string;
  };
  /** Epoch-ms start timestamps keyed by toolCallId so running tool timers persist across page reloads. */
  toolStartedAt?: Record<string, number>;
};

export type WebAgentGitDataStatus = "pending" | "success" | "error" | "skipped";

export type WebAgentCommitData = {
  status: WebAgentGitDataStatus;
  committed?: boolean;
  pushed?: boolean;
  commitMessage?: string;
  commitSha?: string;
  url?: string;
  error?: string;
};

export type WebAgentPrData = {
  status: WebAgentGitDataStatus;
  created?: boolean;
  syncedExisting?: boolean;
  prNumber?: number;
  url?: string;
  error?: string;
  skipReason?: string;
  requiresManualCreation?: boolean;
};

export type WebAgentSnippetData = {
  content: string;
  filename: string;
};

export type WebAgentWorkspaceStatusData = {
  status: "setting-up";
  message: string;
};

export type WebAgentDataParts = {
  commit: WebAgentCommitData;
  pr: WebAgentPrData;
  snippet: WebAgentSnippetData;
  "workspace-status": WebAgentWorkspaceStatusData;
};

// All types derived from the agent
export type WebAgentTools = WebAgent["tools"];
export type WebAgentUITools = InferUITools<WebAgentTools>;
export type WebAgentUIMessage = UIMessage<
  WebAgentMessageMetadata,
  WebAgentDataParts,
  WebAgentUITools
>;
export type WebAgentUIMessagePart = WebAgentUIMessage["parts"][number];
export type WebAgentCommitDataPart = Extract<
  WebAgentUIMessagePart,
  { type: "data-commit" }
>;
export type WebAgentPrDataPart = Extract<
  WebAgentUIMessagePart,
  { type: "data-pr" }
>;
export type WebAgentSnippetDataPart = Extract<
  WebAgentUIMessagePart,
  { type: "data-snippet" }
>;
export type WebAgentUIToolPart =
  | DynamicToolUIPart
  | ToolUIPart<WebAgentUITools>;
