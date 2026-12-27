import { providerBudgetForCredit } from "@/lib/billing/model-deals";
import { estimateModelUsageCost, type AvailableModelCost } from "@/lib/models";
import type { LanguageModelUsage } from "ai";
import { extractCacheWriteDetails } from "@entry-agents/agent/cache-write-lifetimes";
import type { SubagentBudgetGuard } from "@entry-agents/agent";

/**
 * REAL-TIME window/balance spend capping (owner 2026-09-15: "make the
 * usage for the entry plan real time so users can't drain more than
 * their usage").
 *
 * Before, the Entry-window and hard-balance gates only reacted AFTER a
 * model step finished (the finish-step handler debits, decrements the
 * in-memory counters and aborts). A step that started just under the
 * limit could overshoot it by its full input+output cost -- on a big
 * context that's a real overshoot of the $10/5h window.
 *
 * This closes the gap BEFORE the model call, in two ways:
 *  1. If even the ESTIMATED INPUT cost doesn't fit the remaining
 *     budget, block the step entirely (zero further spend) -- the turn
 *     ends with the same windowExhausted/creditExhausted flags the
 *     reactive path sets.
 *  2. Otherwise clamp the model's maxOutputTokens so the worst-case
 *     OUTPUT cost fits what's left of the budget. The residual
 *     overshoot shrinks from "one whole step" to "input-estimate error",
 *     typically a few cents.
 *
 * Deliberately conservative where estimation is uncertain: input is
 * priced using the LAST step's measured cache reads (no assumed cache
 * for new context). Input uses a 20% growth margin or the measured net
 * payload expansion, whichever is larger. These are token estimates,
 * not exact provider billing or a guarantee of cache reuse.
 *
 * Pure policy -- bun-testable, no server-only imports.
 */

export type RealtimeSpendBlockReason =
  | "window"
  | "credit"
  | "turn"
  | "unpriced"
  | null;

export interface RealtimeSpendCap {
  /**
   * "window" -> abort the step before it starts; the Entry window is
   * the binding budget. "credit" -> same, but the balance is binding
   * (message should say "top up", not "window refills"). null -> run
   * the step (possibly clamped).
   */
  blockReason: RealtimeSpendBlockReason;
  /**
   * maxOutputTokens clamp for the model call, or undefined when no
   * clamp is needed (budget comfortable / pricing unknown).
   */
  maxOutputTokens?: number;
}

/** Below this many affordable output tokens a step can't do useful
 * work (a single tool call's JSON args often exceed it) -- block the
 * step instead of emitting a guaranteed-truncated, still-billed one. */
const MIN_USEFUL_OUTPUT_TOKENS = 200;

/** Above this the clamp is a no-op vs. the model's own headroom -- skip
 * it so ordinary turns never see a maxOutputTokens at all. */
const CLAMP_CEILING_TOKENS = 32_768;

/** Margin kept between the clamp and the exact remaining budget, to
 * absorb float jitter and small estimation error on the output side. */
const OUTPUT_BUDGET_MARGIN = 0.98;

export function estimateNextStepInputTokens(
  lastStepUsage: LanguageModelUsage | undefined,
  /**
   * LAZY on purpose (perf, owner 2026-09-15: "make sure all these
   * checks don't make the agent response slow"): serializing the full
   * conversation costs ~5-15ms per step on large contexts, and it's
   * only needed on the FIRST step of a turn (no measured baseline
   * yet). Pass a getter, not a number -- on every later step the
   * getter is never invoked and this whole function stays O(1).
   */
  getSerializedMessagesCharCount: () => number,
  serializedGrowthBytes = 0,
): number {
  if (lastStepUsage?.inputTokens) {
    // The next step's prompt is the last one plus the tool results and
    // (occasionally) a new user message appended since -- 20% growth
    // covers typical multi-tool steps.
    const growthTokens = Number.isFinite(serializedGrowthBytes)
      ? Math.ceil(Math.max(0, serializedGrowthBytes) / 4)
      : 0;
    return Math.max(
      Math.ceil(lastStepUsage.inputTokens * 1.2),
      lastStepUsage.inputTokens + growthTokens,
    );
  }
  // First step of a turn: no measured baseline. Rough heuristic -- 4
  // chars/token for the conversation plus a flat 8k for the system
  // prompt + tool schemas.
  return Math.ceil(getSerializedMessagesCharCount() / 4) + 8_000;
}

/** Net growth of an already measured serialized prompt. This is an estimate,
 * not tokenization: only compare consecutive textual payloads with the same
 * measured provider usage. Negative deltas (trimming) do not refund tokens. */
export function estimateSerializedPromptGrowth(input: {
  previous?: { bytes: number; modelId: string; inputTokens: number };
  currentBytes: number;
  modelId: string;
  measuredInputTokens?: number;
  contextChanged: boolean;
  containsMedia: boolean;
}): number {
  const { previous } = input;
  if (
    !previous ||
    input.contextChanged ||
    input.containsMedia ||
    previous.modelId !== input.modelId ||
    previous.inputTokens !== input.measuredInputTokens
  )
    return 0;
  return Math.max(0, input.currentBytes - previous.bytes);
}

/** Never charge newly appended tokens at the previous cache-read rate. The
 * prior cache is a ceiling, not a promise: a route/cache can still miss. */
export function estimateCachedInputTokens(
  estimatedInputTokens: number,
  usage: LanguageModelUsage | undefined,
): number {
  const priorInput = usage?.inputTokens ?? 0;
  const priorCached = Math.max(
    0,
    Math.min(
      usage?.inputTokenDetails?.cacheReadTokens ??
        usage?.cachedInputTokens ??
        0,
      priorInput,
    ),
  );
  return priorInput > 0
    ? Math.floor(
        Math.min(
          priorCached,
          (Math.max(0, estimatedInputTokens) * priorCached) / priorInput,
        ),
      )
    : 0;
}

/** Resolve output pricing at the actual context tier, not the zero-input
 * base tier. Subtract unchanged input cost to isolate one million outputs. */
export function estimateMillionOutputCostForContext(
  inputTokens: number,
  cost: AvailableModelCost | undefined,
): number | undefined {
  const usage = { inputTokens, cachedInputTokens: 0, outputTokens: 0 };
  const input = estimateModelUsageCost(usage, cost);
  const withOutput = estimateModelUsageCost(
    { ...usage, outputTokens: 1_000_000 },
    cost,
  );
  if (input === undefined || withOutput === undefined) return undefined;
  const output = withOutput - input;
  return Number.isFinite(output) && output >= 0 ? output : undefined;
}

/**
 * Shared affordable-output math for both the main-model cap and the
 * subagent guard: given a budget in cents and a model's pricing, how
 * many output tokens fit (with the same 98% margin), or should the
 * call be blocked (< MIN_USEFUL_OUTPUT_TOKENS)? Comfortable budgets get
 * no clamp at all (CLAMP_CEILING_TOKENS).
 */
export function computeAffordableOutputTokens(
  budgetCents: number,
  cost: AvailableModelCost | undefined,
): { stop: boolean; maxOutputTokens?: number } {
  if (budgetCents <= 0) {
    return { stop: true };
  }
  if (!cost) {
    return { stop: false };
  }
  const candidateContexts = [
    0,
    ...Object.keys(cost).flatMap((key) => {
      const match = /^context_over_(\d+)k$/i.exec(key);
      return match ? [Number(match[1]) * 1000 + 1] : [];
    }),
  ];
  const prices = candidateContexts.map((tokens) =>
    estimateMillionOutputCostForContext(tokens, cost),
  );
  const millionOutputCostUsd = prices.every((price) => price !== undefined)
    ? Math.max(...(prices as number[]))
    : undefined;
  if (millionOutputCostUsd === undefined || millionOutputCostUsd <= 0) {
    return { stop: false };
  }
  const centsPerOutputToken = (millionOutputCostUsd * 100) / 1_000_000;
  const affordableOutputTokens = Math.floor(
    (budgetCents * OUTPUT_BUDGET_MARGIN) / centsPerOutputToken,
  );
  if (affordableOutputTokens < MIN_USEFUL_OUTPUT_TOKENS) {
    return { stop: true };
  }
  if (affordableOutputTokens >= CLAMP_CEILING_TOKENS) {
    return { stop: false };
  }
  return { stop: false, maxOutputTokens: affordableOutputTokens };
}

/**
 * Apply a spend to the in-memory window/balance budgets -- the SAME
 * mutation the main-model finish-step handler performs, extracted so
 * the subagent guard (which also spends from these budgets) can share
 * one tested code path. Pure: returns the new counters + whether the
 * spend exhausted a budget and which one.
 */
export function applySpendToBudgets(input: {
  remainingWindowBudgetCents: number | null;
  remainingBalanceCents: number;
  enforceCreditBlock: boolean;
  costCents: number;
}): {
  remainingWindowBudgetCents: number | null;
  remainingBalanceCents: number;
  exhaustedReason: "window" | "credit" | null;
} {
  const {
    remainingWindowBudgetCents,
    remainingBalanceCents,
    enforceCreditBlock,
    costCents,
  } = input;

  let windowBudget = remainingWindowBudgetCents;
  if (windowBudget !== null) {
    windowBudget -= costCents;
  }

  let balance = remainingBalanceCents;
  if (enforceCreditBlock) {
    balance -= costCents;
  }

  // Which budget binds FIRST (smallest after spend) decides the
  // wording the user sees: "window refills" vs "top up".
  const candidates: Array<{ cents: number; reason: "window" | "credit" }> = [];
  if (windowBudget !== null) {
    candidates.push({ cents: windowBudget, reason: "window" });
  }
  if (enforceCreditBlock) {
    candidates.push({ cents: balance, reason: "credit" });
  }
  const exhaustedReason =
    candidates.length > 0 && Math.min(...candidates.map((c) => c.cents)) <= 0
      ? candidates.reduce((a, b) => (b.cents < a.cents ? b : a)).reason
      : null;

  return {
    remainingWindowBudgetCents: windowBudget,
    remainingBalanceCents: balance,
    exhaustedReason,
  };
}

export function computeRealtimeSpendCap(input: {
  remainingWindowBudgetCents: number | null;
  remainingBalanceCents: number;
  enforceCreditBlock: boolean;
  remainingTurnBudgetCents?: number;
  requireKnownPricing?: boolean;
  modelMaxOutputTokens?: number;
  estimatedInputTokens: number;
  lastStepUsage: LanguageModelUsage | undefined;
  cost: AvailableModelCost | undefined;
}): RealtimeSpendCap {
  const {
    remainingWindowBudgetCents,
    remainingBalanceCents,
    enforceCreditBlock,
    remainingTurnBudgetCents,
    requireKnownPricing,
    modelMaxOutputTokens,
    estimatedInputTokens,
    lastStepUsage,
    cost,
  } = input;

  const budgets: Array<{
    cents: number;
    reason: "window" | "credit" | "turn";
  }> = [];
  if (
    remainingWindowBudgetCents !== null &&
    Number.isFinite(remainingWindowBudgetCents)
  ) {
    budgets.push({ cents: remainingWindowBudgetCents, reason: "window" });
  }
  if (enforceCreditBlock) {
    budgets.push({ cents: remainingBalanceCents, reason: "credit" });
  }
  if (
    remainingTurnBudgetCents !== undefined &&
    Number.isFinite(remainingTurnBudgetCents)
  ) {
    budgets.push({ cents: remainingTurnBudgetCents, reason: "turn" });
  }
  if (budgets.length === 0) {
    // Non-windowed admin (balance gate exempt, no windows): nothing to
    // enforce in real time -- behave exactly as before.
    return { blockReason: null };
  }

  const binding = budgets.reduce((a, b) => (b.cents < a.cents ? b : a));

  if (binding.cents <= 0) {
    return { blockReason: binding.reason };
  }

  if (!cost) {
    // Unknown pricing: can't pre-compute affordability. Keep the old
    // reactive-only enforcement rather than guessing.
    return { blockReason: requireKnownPricing ? "unpriced" : null };
  }

  const estimatedCachedTokens = estimateCachedInputTokens(
    estimatedInputTokens,
    lastStepUsage,
  );

  const inputCostUsd = estimateModelUsageCost(
    {
      inputTokens: estimatedInputTokens,
      cachedInputTokens: estimatedCachedTokens,
      outputTokens: 0,
    },
    cost,
  );
  if (
    inputCostUsd === undefined ||
    !Number.isFinite(inputCostUsd) ||
    inputCostUsd < 0
  ) {
    return { blockReason: requireKnownPricing ? "unpriced" : null };
  }
  const inputCostCents = inputCostUsd * 100;

  const remainingForOutputCents = binding.cents - inputCostCents;
  if (remainingForOutputCents <= 0) {
    // Even the input alone doesn't fit -- block before spending.
    return { blockReason: binding.reason };
  }

  // Price 1M output tokens to get the per-token output price, reusing
  // the same tier resolution as real billing.
  const millionOutputCostUsd = estimateMillionOutputCostForContext(
    estimatedInputTokens,
    cost,
  );
  if (
    millionOutputCostUsd === undefined ||
    !Number.isFinite(millionOutputCostUsd)
  ) {
    return { blockReason: requireKnownPricing ? "unpriced" : null };
  }
  if (millionOutputCostUsd <= 0) return { blockReason: null };
  const centsPerOutputToken = (millionOutputCostUsd * 100) / 1_000_000;

  const affordableOutputTokens = Math.floor(
    (remainingForOutputCents * OUTPUT_BUDGET_MARGIN) / centsPerOutputToken,
  );

  if (affordableOutputTokens < MIN_USEFUL_OUTPUT_TOKENS) {
    // The step can't afford a useful response -- block it cleanly
    // instead of generating a truncated one.
    return { blockReason: binding.reason };
  }
  const knownOutputLimit =
    typeof modelMaxOutputTokens === "number" &&
    Number.isFinite(modelMaxOutputTokens) &&
    modelMaxOutputTokens > 0
      ? modelMaxOutputTokens
      : null;
  if (knownOutputLimit !== null && affordableOutputTokens >= knownOutputLimit) {
    return { blockReason: null };
  }
  if (
    knownOutputLimit === null &&
    affordableOutputTokens >= CLAMP_CEILING_TOKENS
  ) {
    // For an explicit per-run spend cap with unknown model output limit,
    // avoid allowing unbounded output when the cap is binding.
    if (requireKnownPricing)
      return { blockReason: null, maxOutputTokens: CLAMP_CEILING_TOKENS };
    return { blockReason: null };
  }
  return { blockReason: null, maxOutputTokens: affordableOutputTokens };
}

/**
 * Host-side implementation of the framework's SubagentBudgetGuard
 * (packages/agent types). Closes the last real-time gap (2026-09-15):
 * subagent usage used to hit the ledger only at chat-post-finish, so a
 * subagent could spend past an Entry window mid-task.
 *
 * The guard shares the parent turn's IN-MEMORY window/balance counters
 * via callbacks -- it never writes ledger rows itself (the durable
 * subagent debit still happens at chat-post-finish; double-billing is
 * impossible by construction).
 *
 * Pure: all billing state flows through the callbacks, so the factory
 * is fully bun-testable.
 */
export interface SubagentBudgetGuardCallbacks {
  getWindowRemainingCents(): number | null;
  getBalanceRemainingCents(): number;
  getTurnRemainingCents?(modelId: string): number;
  getCreditMultiplier?(modelId: string): number;
  getEnforceCreditBlock(): boolean;
  /**
   * Apply a spend to the live counters (mirrors the main-model
   * finish-step mutation, including tripping the exhausted flags) and
   * optionally queue a real-time ledger debit for the subagent step.
   * `subagentStepId` identifies the (subagent, step) pair for the
   * debit's billing reference -- see buildSubagentBillingReference.
   */
  spendCents(
    costCents: number,
    costUsd?: number,
    modelId?: string,
    subagentStepId?: string,
  ): ReturnType<typeof applySpendToBudgets>;
  getCost(modelId: string): AvailableModelCost | undefined;
}

/**
 * Billing reference for ONE subagent model step, recorded real-time by
 * the host's subagent budget guard (see chat.ts). The DB ledger dedupes
 * on (userId, reference) via onConflictDoNothing, so the subagent
 * segment must be a deterministic function of the (subagent, step) pair
 * -- NOT of this execution's finish order. A per-execution counter there
 * restarts on a workflow step replay while concurrent subagents finish
 * in timing-dependent order, so a replayed ":subagent-step:1" belonging
 * to a DIFFERENT subagent collides with the first attempt's row and the
 * ledger silently drops it (undercharge + model misattribution). The
 * host instead passes `subagentStepId` derived from the launching task
 * tool call's own id (unique per subagent, present on the exact path
 * that records usage -- see packages/agent tools/task.ts) plus the
 * subagent's internal step index.
 *
 * Kept raw (no hash): the reference column is unconstrained text and
 * AI-SDK tool call ids are short fixed-charset strings, so the raw id
 * keeps a ledger row greppable straight back to the tool call.
 */
export function buildSubagentBillingReference(input: {
  workflowRunId: string;
  stepNumber: number;
  subagentStepId: string;
}): string {
  const { workflowRunId, stepNumber, subagentStepId } = input;
  return `${workflowRunId}:main-step:${stepNumber}:subagent-step:${subagentStepId}`;
}

export function buildSubagentBudgetGuard(
  callbacks: SubagentBudgetGuardCallbacks,
): SubagentBudgetGuard {
  const bindingBudget = (
    modelId: string,
  ): {
    cents: number;
    reason: "window" | "credit" | "turn";
  } | null => {
    const candidates: Array<{
      cents: number;
      reason: "window" | "credit" | "turn";
    }> = [];
    const multiplier = callbacks.getCreditMultiplier?.(modelId) ?? 1;
    const windowBudget = providerBudgetForCredit(
      callbacks.getWindowRemainingCents(),
      multiplier,
    );
    if (windowBudget !== null && Number.isFinite(windowBudget)) {
      candidates.push({ cents: windowBudget, reason: "window" });
    }
    if (callbacks.getEnforceCreditBlock()) {
      const balance = providerBudgetForCredit(
        callbacks.getBalanceRemainingCents(),
        multiplier,
      );
      if (balance !== null)
        candidates.push({ cents: balance, reason: "credit" });
    }
    const turnBudget = callbacks.getTurnRemainingCents?.(modelId);
    if (turnBudget !== undefined && Number.isFinite(turnBudget))
      candidates.push({ cents: turnBudget, reason: "turn" });
    if (candidates.length === 0) {
      return null;
    }
    return candidates.reduce((a, b) => (b.cents < a.cents ? b : a));
  };

  return {
    planSubagent(modelId: string) {
      const binding = bindingBudget(modelId);
      if (!binding) {
        return { stop: false };
      }
      // FAIL CLOSED on unpriced models.
      if (callbacks.getCost(modelId) === undefined) {
        return {
          stop: true,
          reason: binding.reason,
        };
      }
      const affordable = computeAffordableOutputTokens(
        binding.cents,
        callbacks.getCost(modelId),
      );
      if (affordable.stop) {
        return { stop: true, reason: binding.reason };
      }
      return {
        stop: false,
        ...(affordable.maxOutputTokens !== undefined
          ? { maxOutputTokens: affordable.maxOutputTokens }
          : {}),
      };
    },

    noteSubagentStepUsage(
      modelId: string,
      usage: LanguageModelUsage,
      subagentStepId?: string,
    ) {
      const binding = bindingBudget(modelId);
      const costUsd = estimateModelUsageCost(
        {
          inputTokens: usage.inputTokens ?? 0,
          cachedInputTokens:
            usage.inputTokenDetails?.cacheReadTokens ??
            usage.cachedInputTokens ??
            0,
          cacheWriteInputTokens: usage.inputTokenDetails?.cacheWriteTokens,
          cacheWriteDetails: extractCacheWriteDetails(usage, undefined),
          outputTokens: usage.outputTokens ?? 0,
        },
        callbacks.getCost(modelId),
      );
      if (costUsd === undefined) {
        if (!binding) {
          return { stop: false };
        }
        return { stop: true, reason: binding.reason };
      }
      const costCents = Math.max(0, Math.round(costUsd * 100));
      const state = callbacks.spendCents(
        costCents,
        costUsd,
        modelId,
        subagentStepId,
      );
      if (state.exhaustedReason) {
        return { stop: true, reason: state.exhaustedReason };
      }
      if ((callbacks.getTurnRemainingCents?.(modelId) ?? Infinity) <= 0) {
        return { stop: true, reason: "turn" };
      }
      return { stop: false };
    },
  };
}
