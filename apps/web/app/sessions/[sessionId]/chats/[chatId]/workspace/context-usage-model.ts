import type { LanguageModelUsage } from "ai";
import { formatTokens } from "@entry-agents/shared";
import type { WebAgentUIMessage } from "@/app/types";
import {
  extractCachedInputTokens,
  extractReportedCacheWriteTokens,
} from "@/lib/chat/usage-extract";
import type { ModelOption } from "@/lib/model-options";
import { isPartialCacheWriteReceipt } from "@entry-agents/agent/cache-usage";
import { estimateModelUsageCost } from "@/lib/models";

/**
 * Context categories in steps of monochrome ivory, brightest first —
 * ported 1:1 from Sable's `src/features/rail/ContextTab.tsx`.
 */
export const CONTEXT_STEPS = [
  0.9, 0.66, 0.48, 0.35, 0.26, 0.19, 0.14, 0.1,
] as const;

/**
 * Matches Entry's `AUTO_COMPACT_THRESHOLD = 0.95` from
 * `packages/agent/context-management/auto-compact.ts`.
 */
export const AUTO_COMPACT_THRESHOLD = 0.95;
export const AUTO_COMPACT_BUFFER_RATIO = 1 - AUTO_COMPACT_THRESHOLD;

export function contextStepTint(index: number): string {
  const step = CONTEXT_STEPS[Math.min(index, CONTEXT_STEPS.length - 1)] ?? 0.1;
  return `rgb(var(--cx-step-rgb) / ${step})`;
}

export interface ContextSegment {
  name: string;
  tokens: number;
  color: string;
}

export type CostSource = "gateway" | "estimated" | "mixed";

export interface SessionUsageTotals {
  /** Total input tokens across the session (new input + cache read + cache write). */
  totalInputTokens: number;
  /** Input remaining after reported cache reads and writes; may include unreported writes. */
  inputTokens: number;
  /** Output tokens across the session (excluding reasoning tokens when separated). */
  outputTokens: number;
  /** Cached input (prompt cache read) tokens across the session. */
  cacheReadTokens: number;
  /** Prompt cache creation / write tokens across the session. */
  cacheWriteTokens: number;
  cacheWriteCoverage: "unknown" | "partial" | "complete";
  /** Model reasoning / thinking tokens across the session. */
  reasoningTokens: number;
  /** Total tokens processed across the session. */
  totalTokens: number;
  /** Prompt cache hit rate (0..100), or null when no input tokens yet. */
  cacheHitRate: number | null;
  /** Number of user turns in this conversation. */
  turns: number;
  /** Cumulative session cost in USD, if known. */
  costUsd: number | undefined;
  costSource: CostSource | undefined;
  /** At least one turn has unverified cost; the aggregate is not a complete total. */
  costUnverified?: true;
}

export type ContextUsageProvenance =
  | { kind: "awaiting" }
  | { kind: "measured"; modelId: string }
  | {
      kind: "estimate";
      reason: "model-changed" | "auto-route" | "unknown-window";
      measuredModelName: string;
    }
  | { kind: "estimate"; reason: "unknown-model" | "compaction" };

export function contextEstimateDescription(
  provenance: ContextUsageProvenance,
): string | null {
  if (provenance.kind !== "estimate") return null;
  if (provenance.reason === "compaction") return "Estimated after compaction.";
  if (provenance.reason === "unknown-window")
    return `Last measured on ${provenance.measuredModelName}. The selected model’s context limit is unavailable.`;
  if (provenance.reason === "auto-route")
    return `Last measured on ${provenance.measuredModelName}. Auto may route to a different model.`;
  if (provenance.reason === "model-changed")
    return `Last measured on ${provenance.measuredModelName}. Actual usage on the selected model may differ.`;
  return "Last receipt has no confirmed model identity.";
}

export interface ContextWindowBreakdown {
  /** Provenance of the count, independent of the selected-model denominator. */
  provenance: ContextUsageProvenance;
  /** Active context window tokens from the most recent non-empty assistant step or compaction estimate. */
  total: number;
  /** Maximum model context window in tokens. */
  max: number;
  /** Reserved autocompact buffer in tokens. */
  buffer: number;
  /** Remaining tokens before auto-compaction triggers (or free space if buffer === 0). */
  free: number;
  /** Utilization percentage (0..100), estimated when provenance is not measured. */
  pct: number;
  /** Sable's warning threshold (`pct > 80`). */
  warn: boolean;
  /** Used segments sorted descending by tokens, painted brightest first. */
  segments: ContextSegment[];
  /** Whether a per-category breakdown is available. */
  detailed: boolean;
  /** Active model ID. */
  modelId: string;
  /** Display label for the active model. */
  modelName: string;
  /** Cumulative session totals across all turns. */
  sessionTotals: SessionUsageTotals;
}

/**
 * Format a context percentage the exact Sable way:
 * `<1` when strictly between 0 and 1, otherwise rounded integer string.
 */
export function formatPercentDisplay(pct: number): string {
  if (pct > 0 && pct < 1) return "<1";
  return String(Math.round(pct));
}

/**
 * Format a legend row share the exact Sable way (`share()` in ContextTab.tsx).
 */
export function formatShare(tokens: number, max: number): string {
  if (max <= 0 || tokens <= 0) return "0%";
  const p = (tokens / max) * 100;
  if (p > 0 && p < 1) return "<1%";
  return `${Math.round(p)}%`;
}

/**
 * Format USD session cost matching Sable's `formatCost` / `money`.
 */
export function formatCostUsd(usd: number | undefined): string {
  if (usd === undefined) return "—";
  if (usd > 0 && usd < 0.01) return "<$0.01";
  return usd.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: usd >= 100 ? 0 : 2,
    minimumFractionDigits: usd >= 100 ? 0 : 2,
  });
}

/** Context totals are display information, not a wallet balance or invoice. */
export function getSessionCostDisplay(totals: SessionUsageTotals) {
  const hasEstimate =
    totals.costSource === "estimated" || totals.costSource === "mixed";
  if (totals.costUnverified) {
    return {
      label:
        totals.costUsd === undefined
          ? "Cost unverified"
          : hasEstimate
            ? "Estimated cost (incomplete)"
            : "Recorded cost (incomplete)",
      value: formatCostUsd(totals.costUsd),
      title: hasEstimate
        ? "Includes estimates; some model usage cost is unverified."
        : "Some model usage cost is unverified. This is not the final total.",
    };
  }
  return {
    label: hasEstimate ? "Estimated cost" : "Cost",
    value: formatCostUsd(totals.costUsd),
    title: hasEstimate ? "Includes estimated model usage cost." : undefined,
  };
}

function partitionUsage(usage: LanguageModelUsage) {
  const inp = Math.max(0, usage.inputTokens ?? 0);
  const out = Math.max(0, usage.outputTokens ?? 0);
  const cacheRead = Math.min(extractCachedInputTokens(usage), inp);
  const reportedWrite = extractReportedCacheWriteTokens(usage);
  // Inconsistent protocol details cannot establish a reliable write count.
  const writeReported =
    reportedWrite !== undefined && reportedWrite <= inp - cacheRead;
  const writeKnown = writeReported && !isPartialCacheWriteReceipt(usage);
  const cacheWrite = writeReported ? reportedWrite : 0;
  const reasoning = Math.min(
    Math.max(
      0,
      usage.outputTokenDetails?.reasoningTokens ?? usage.reasoningTokens ?? 0,
    ),
    out,
  );
  return {
    inp,
    out,
    cacheRead,
    cacheWrite,
    writeKnown,
    writeReported,
    reasoning,
  };
}

export function formatCacheWriteTotal(totals: SessionUsageTotals): string {
  if (totals.cacheWriteCoverage === "complete")
    return formatTokens(totals.cacheWriteTokens);
  return totals.cacheWriteTokens > 0
    ? `≥${totals.cacheWriteTokens.toLocaleString("en-US")}`
    : "—";
}

export function cacheWriteTotalDescription(totals: SessionUsageTotals): string {
  if (totals.cacheWriteCoverage === "complete")
    return `${totals.cacheWriteTokens.toLocaleString("en-US")} provider-reported prompt cache-write tokens`;
  if (totals.cacheWriteCoverage === "partial")
    return `${totals.cacheWriteTokens.toLocaleString("en-US")} reported cache-write tokens; some receipts lack details`;
  return "Cache-write details unavailable";
}

function usageTokenSum(usage: LanguageModelUsage | undefined): number {
  if (!usage) return 0;
  return (
    Math.max(0, usage.inputTokens ?? 0) + Math.max(0, usage.outputTokens ?? 0)
  );
}

export function deriveContextWindowBreakdown(
  messages: WebAgentUIMessage[],
  modelId: string,
  modelOptions: ModelOption[],
  contextLimitOverride?: number | null,
  compactionThresholdOverride?: number | null,
): ContextWindowBreakdown {
  let latestNewInput = 0;
  let latestCacheRead = 0;
  let latestCacheWrite = 0;
  let latestReasoning = 0;
  let latestOutput = 0;
  let latestTotal = 0;
  let latestWriteKnown = false;
  let latestUsageModelId: string | undefined;
  let latestUsageIsCompaction = false;

  let totalNewInput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let knownWrites = 0;
  let unknownWrites = 0;
  let totalReasoning = 0;
  let totalOutput = 0;
  let totalCost = 0;
  let hasGatewayCost = false;
  let hasEstimatedCost = false;
  let costUnverified = false;
  let turns = 0;
  let lastMessageModelId = "";

  for (const msg of messages) {
    if (msg.role === "user") {
      turns += 1;
      continue;
    }
    if (msg.role !== "assistant") continue;
    const meta = msg.metadata;
    if (!meta) continue;

    if (meta.modelId) {
      lastMessageModelId = meta.modelId;
    }

    // Active context window occupancy = the last non-empty step sent to the model.
    // Ignore trailing aborted/error messages with 0 tokens so the meter never resets to 0.
    const directUsage =
      usageTokenSum(meta.lastStepUsage) > 0 ? meta.lastStepUsage : undefined;
    const lastMeasuredStep = meta.stepBreakdown?.findLast(
      (step) => usageTokenSum(step.usage) > 0,
    );
    const lastUsage =
      directUsage ??
      lastMeasuredStep?.usage ??
      // A cumulative turn receipt is not a measurement of one context window.
      (meta.stepFinishReasons?.length === 1
        ? meta.totalMessageUsage
        : undefined);
    if (usageTokenSum(lastUsage) > 0 && lastUsage) {
      const { inp, out, cacheRead, cacheWrite, writeKnown, reasoning } =
        partitionUsage(lastUsage);
      latestWriteKnown = writeKnown;
      latestUsageIsCompaction = Boolean(meta.isCompactionNotice);
      // The step receipt carries the producing model, unlike message-level
      // modelId which can advance on a failed or fallback attempt. When both
      // direct and step receipts exist but disagree, or a legacy step has no
      // own model ID, do not inherit a potentially newer message model ID.
      const stepUsage = lastMeasuredStep?.usage;
      const matchingStep =
        !directUsage ||
        (stepUsage?.inputTokens === directUsage.inputTokens &&
          stepUsage?.outputTokens === directUsage.outputTokens);
      latestUsageModelId = !latestUsageIsCompaction
        ? lastMeasuredStep
          ? matchingStep
            ? lastMeasuredStep.modelId
            : undefined
          : meta.modelId
        : undefined;
      // AI SDK `inputTokens` = total prompt size (uncached + cacheRead + cacheWrite).
      // Splitting cleanly guarantees NewInput + CacheRead + CacheWrite + Reasoning + Output === total.
      latestCacheRead = cacheRead;
      latestCacheWrite = cacheWrite;
      latestNewInput = Math.max(0, inp - cacheRead - cacheWrite);
      latestReasoning = reasoning;
      latestOutput = Math.max(0, out - reasoning);
      latestTotal = inp + out;
    }

    // Synthetic compaction notices reset the live context occupancy without
    // adding fake tokens/cost to cumulative session billing totals.
    if (meta.isCompactionNotice) {
      continue;
    }

    // Cumulative session totals across all steps of the conversation.
    // Always prefer aggregated stepBreakdown when available: each entry is
    // recorded once per actual model step, whereas legacy totalMessageUsage
    // could be skewed by segment handoffs or triangular step accumulation.
    const stepReceipts = (meta.stepBreakdown ?? []).flatMap((step) =>
      step.usage ? [step.usage] : [],
    );
    const fallback = meta.totalMessageUsage ?? meta.lastStepUsage;
    const receipts =
      stepReceipts.length > 0 ? stepReceipts : fallback ? [fallback] : [];
    if (
      stepReceipts.length > 0 &&
      stepReceipts.length < (meta.stepBreakdown?.length ?? 0)
    ) {
      unknownWrites += 1;
    }
    for (const usage of receipts) {
      const {
        inp,
        out,
        cacheRead,
        cacheWrite,
        writeKnown,
        writeReported,
        reasoning,
      } = partitionUsage(usage);
      if (inp > 0) {
        if (writeReported) knownWrites += 1;
        if (!writeKnown) unknownWrites += 1;
      }
      totalNewInput += Math.max(0, inp - cacheRead - cacheWrite);
      totalCacheRead += cacheRead;
      totalCacheWrite += cacheWrite;
      totalReasoning += reasoning;
      totalOutput += Math.max(0, out - reasoning);
    }
    // A flagged receipt is authoritative evidence that the turn's cost is
    // unresolved. Never reconstruct its missing charge from today's catalog,
    // even if the original usage counts or other step receipts are present.
    const turnCostUnverified =
      meta.usageCostUnverified === true ||
      meta.stepBreakdown?.some((step) => step.usageCostUnverified === true);
    if (turnCostUnverified) {
      costUnverified = true;
      const positiveRecorded = (value: unknown): value is number =>
        typeof value === "number" && Number.isFinite(value) && value > 0;
      const direct = meta.totalMessageCost;
      // An aggregate is already inclusive of the recorded step receipts.
      // Only if it has no usable positive amount consider individual costs.
      if (positiveRecorded(direct)) {
        if (Number.isFinite(totalCost + direct)) {
          totalCost += direct;
          hasGatewayCost = true;
        }
      } else {
        for (const step of meta.stepBreakdown ?? []) {
          if (
            positiveRecorded(step.cost) &&
            Number.isFinite(totalCost + step.cost)
          ) {
            totalCost += step.cost;
            hasGatewayCost = true;
          }
        }
      }
      continue;
    }
    if (receipts.length > 0 || typeof meta.totalMessageCost === "number") {
      if (
        typeof meta.totalMessageCost === "number" &&
        Number.isFinite(meta.totalMessageCost)
      ) {
        totalCost += meta.totalMessageCost;
        hasGatewayCost = true;
      } else if (meta.stepBreakdown && meta.stepBreakdown.length > 0) {
        // Price per-step whenever stepBreakdown is available so multi-step summed
        // input tokens never falsely trigger single-step context pricing tiers.
        for (const step of meta.stepBreakdown) {
          if (typeof step.cost === "number" && Number.isFinite(step.cost)) {
            totalCost += step.cost;
            hasGatewayCost = true;
            continue;
          }
          if (!step.usage) continue;
          const stepModelId = step.modelId ?? meta.modelId ?? modelId;
          const costSpec = modelOptions.find((m) => m.id === stepModelId)?.cost;
          const {
            inp: sInp,
            cacheRead: sCacheRead,
            cacheWrite: sCacheWrite,
          } = partitionUsage(step.usage);
          const est = estimateModelUsageCost(
            {
              inputTokens: sInp,
              cachedInputTokens: sCacheRead,
              cacheWriteInputTokens: sCacheWrite,
              outputTokens: Math.max(0, step.usage.outputTokens ?? 0),
            },
            costSpec,
          );
          if (typeof est === "number") {
            totalCost += est;
            hasEstimatedCost = true;
          }
        }
      } else if (fallback) {
        const { inp, out, cacheRead, cacheWrite } = partitionUsage(fallback);
        const msgModel = meta.modelId ?? modelId;
        const costSpec = modelOptions.find((m) => m.id === msgModel)?.cost;
        const est = estimateModelUsageCost(
          {
            inputTokens: inp,
            cachedInputTokens: cacheRead,
            cacheWriteInputTokens: cacheWrite,
            outputTokens: out,
          },
          costSpec,
        );
        if (typeof est === "number") {
          totalCost += est;
          hasEstimatedCost = true;
        }
      }
    }
  }

  // Always follow the live selected model so switching models updates the window
  // limit and model label immediately before the next message completes.
  const effectiveModelId = modelId || lastMessageModelId;
  const activeOption = modelOptions.find((m) => m.id === effectiveModelId);
  // The unresolved Auto alias is a request policy, not a producing model.
  const receiptModelId =
    latestUsageModelId === "auto" ? undefined : latestUsageModelId;
  const measuredModel = modelOptions.find((m) => m.id === receiptModelId);
  const isAuto = effectiveModelId === "auto";
  // Auto has no single context limit. Only use the last actual routed model's
  // known catalog window for a display estimate; never invent one.
  const windowOption = isAuto ? measuredModel : activeOption;
  function validWindow(value: number | null | undefined): number | undefined {
    return typeof value === "number" && Number.isFinite(value) && value > 0
      ? value
      : undefined;
  }
  const max = isAuto
    ? (validWindow(windowOption?.contextWindow) ?? 0)
    : (validWindow(contextLimitOverride) ??
      validWindow(activeOption?.contextWindow) ??
      0);
  const provenance: ContextUsageProvenance =
    latestTotal <= 0
      ? { kind: "awaiting" }
      : latestUsageIsCompaction
        ? { kind: "estimate", reason: "compaction" }
        : !receiptModelId
          ? { kind: "estimate", reason: "unknown-model" }
          : isAuto
            ? {
                kind: "estimate",
                reason: "auto-route",
                measuredModelName: measuredModel?.label ?? receiptModelId,
              }
            : receiptModelId !== effectiveModelId
              ? {
                  kind: "estimate",
                  reason: "model-changed",
                  measuredModelName: measuredModel?.label ?? receiptModelId,
                }
              : max <= 0
                ? {
                    kind: "estimate",
                    reason: "unknown-window",
                    measuredModelName: measuredModel?.label ?? receiptModelId,
                  }
                : { kind: "measured", modelId: receiptModelId };
  const thresholdRatio =
    typeof compactionThresholdOverride === "number" &&
    compactionThresholdOverride > 0 &&
    compactionThresholdOverride <= 1
      ? compactionThresholdOverride
      : typeof windowOption?.compactionThreshold === "number" &&
          windowOption.compactionThreshold > 0 &&
          windowOption.compactionThreshold <= 1
        ? windowOption.compactionThreshold
        : AUTO_COMPACT_THRESHOLD;
  const compactAt = max > 0 ? Math.round(max * thresholdRatio) : 0;
  const buffer = max > 0 ? Math.max(0, max - compactAt) : 0;
  const free = Math.max(0, max - latestTotal - buffer);
  const pct = max > 0 ? Math.min(100, (latestTotal / max) * 100) : 0;

  const rawCategories: Array<{ name: string; tokens: number }> = [
    { name: "Cache read", tokens: latestCacheRead },
    { name: "Cache write", tokens: latestCacheWrite },
    {
      name: latestWriteKnown ? "New input" : "Other input",
      tokens: latestNewInput,
    },
    { name: "Reasoning", tokens: latestReasoning },
    { name: "Output", tokens: latestOutput },
  ];

  const segments: ContextSegment[] = rawCategories
    .filter((c) => c.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
    .map((c, i) => ({
      name: c.name,
      tokens: c.tokens,
      color: contextStepTint(i),
    }));

  const costSource: CostSource | undefined =
    hasGatewayCost && hasEstimatedCost
      ? "mixed"
      : hasGatewayCost
        ? "gateway"
        : hasEstimatedCost
          ? "estimated"
          : undefined;

  const modelName = isAuto
    ? "Auto"
    : (activeOption?.label ??
      activeOption?.shortLabel ??
      effectiveModelId ??
      "");

  const totalInputAll = totalNewInput + totalCacheRead + totalCacheWrite;
  const totalTokens = totalInputAll + totalOutput + totalReasoning;
  const cacheHitRate =
    totalInputAll > 0
      ? Math.round((totalCacheRead / totalInputAll) * 100)
      : null;

  return {
    provenance,
    total: latestTotal,
    max,
    buffer,
    free,
    pct,
    warn: pct > 80,
    segments,
    detailed: segments.length > 0,
    modelId: effectiveModelId,
    modelName,
    sessionTotals: {
      totalInputTokens: totalInputAll,
      inputTokens: totalNewInput,
      outputTokens: totalOutput,
      cacheReadTokens: totalCacheRead,
      cacheWriteTokens: totalCacheWrite,
      cacheWriteCoverage:
        knownWrites === 0
          ? "unknown"
          : unknownWrites > 0
            ? "partial"
            : "complete",
      reasoningTokens: totalReasoning,
      totalTokens,
      cacheHitRate,
      turns,
      costUsd: costSource ? totalCost : undefined,
      costSource,
      ...(costUnverified ? { costUnverified: true as const } : {}),
    },
  };
}
