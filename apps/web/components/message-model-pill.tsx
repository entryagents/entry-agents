"use client";

import { useState } from "react";
import {
  aggregateTurnSpeedFromSteps,
  formatTtft,
} from "@entry-agents/agent/telemetry/speed-tracker";
import type {
  WebAgentMessageMetadata,
  WebAgentStepCostBreakdown,
} from "@/app/types";
import type { ModelOption } from "@/lib/model-options";
import { estimateModelUsageCost } from "@/lib/models";
import {
  ProviderIcon,
  getProviderFromModelId,
  stripProviderPrefix,
} from "@/components/provider-icons";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

interface MessageModelPillProps {
  metadata?: WebAgentMessageMetadata;
  modelOptions: ModelOption[];
}

/**
 * Format a USD cost for compact display alongside the model name.
 * Uses 4 decimals for sub-dollar amounts (typical for a single message)
 * and 2 decimals once we cross $1.
 */
function isValidDisplayCost(amount: unknown): amount is number {
  return typeof amount === "number" && Number.isFinite(amount) && amount >= 0;
}

function formatCostUsd(amount: number): string {
  if (amount === 0) {
    return "$0";
  }
  if (amount >= 1) {
    return (
      "$" +
      amount.toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })
    );
  }
  // Show at least one significant digit for very small costs; cap at 4 decimals.
  if (amount < 0.0001) {
    return "<$0.0001";
  }
  return (
    "$" +
    amount.toLocaleString("en-US", {
      minimumFractionDigits: 4,
      maximumFractionDigits: 4,
    })
  );
}

function formatTokenCount(n: number | undefined): string {
  if (!n) return "0";
  return n.toLocaleString("en-US");
}

function formatDecodeSpeed(tps: number | null | undefined): string | null {
  if (typeof tps !== "number" || !Number.isFinite(tps) || tps <= 0) {
    return null;
  }
  return tps >= 10 ? `${Math.round(tps)} tok/s` : `${tps.toFixed(1)} tok/s`;
}

/**
 * One row in the usage breakdown dropdown: a single model step, its tokens,
 * TTFT, pure decode speed, which tools it called, and its estimated cost.
 */
function StepBreakdownRow({
  step,
  modelOptions,
}: {
  step: WebAgentStepCostBreakdown;
  modelOptions: ModelOption[];
}) {
  const option = step.modelId
    ? modelOptions.find((o) => o.id === step.modelId)
    : undefined;
  const provider =
    option?.provider ?? getProviderFromModelId(step.modelId ?? "");
  const label = option
    ? (option.shortLabel ?? stripProviderPrefix(option.label, provider))
    : (step.modelId ?? "unknown model");

  const cachedTokens = step.usage?.inputTokenDetails?.cacheReadTokens;
  const reasoningTokens = step.usage?.outputTokenDetails?.reasoningTokens;
  const hasTtft =
    typeof step.ttftMs === "number" &&
    Number.isFinite(step.ttftMs) &&
    step.ttftMs >= 0;
  const stepSpeedLabel = formatDecodeSpeed(step.tps);

  return (
    <div className="flex flex-col gap-1 border-b border-border/50 py-2 last:border-b-0 last:pb-0">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <ProviderIcon provider={provider} className="size-3.5 shrink-0" />
          <span className="truncate text-xs font-medium">
            Step {step.stepNumber} · {label}
          </span>
        </div>
        {isValidDisplayCost(step.cost) &&
          (!step.usageCostUnverified || step.cost > 0) && (
            <span
              className="shrink-0 text-xs tabular-nums font-medium text-foreground/80"
              title={
                step.usageCostUnverified
                  ? "Recorded base model cost (lower bound)"
                  : "Base model cost before credit value adjustment"
              }
              aria-label={`${formatCostUsd(step.cost)} ${step.usageCostUnverified ? "recorded base model cost (lower bound)" : "base model cost"} before credit value adjustment`}
            >
              {formatCostUsd(step.cost)}
            </span>
          )}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground tabular-nums">
        <span>in {formatTokenCount(step.usage?.inputTokens)}</span>
        <span>out {formatTokenCount(step.usage?.outputTokens)}</span>
        {Boolean(reasoningTokens) && (
          <span>reasoning {formatTokenCount(reasoningTokens)}</span>
        )}
        {Boolean(cachedTokens) && (
          <span>cached {formatTokenCount(cachedTokens)}</span>
        )}
        {hasTtft ? (
          step.includesHiddenReasoning ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="cursor-help underline decoration-dotted decoration-muted-foreground/50 underline-offset-2">
                  ttft {formatTtft(step.ttftMs)}
                  {stepSpeedLabel ? ` · ${stepSpeedLabel}` : ""}
                </span>
              </TooltipTrigger>
              <TooltipContent side="top" className="text-[11px]">
                Time to first visible token (includes hidden reasoning)
              </TooltipContent>
            </Tooltip>
          ) : (
            <span>
              ttft {formatTtft(step.ttftMs)}
              {stepSpeedLabel ? ` · ${stepSpeedLabel}` : ""}
            </span>
          )
        ) : stepSpeedLabel ? (
          <span>{stepSpeedLabel}</span>
        ) : null}
      </div>
      {step.toolCallNames && step.toolCallNames.length > 0 && (
        <div className="text-[11px] text-muted-foreground/80">
          tools: {step.toolCallNames.join(", ")}
        </div>
      )}
    </div>
  );
}

/**
 * Compact pill shown below an assistant message to indicate model attribution
 * and turn cost/tokens. Survives stops, errors, completions, and real-time streaming.
 */
export function MessageModelPill({
  metadata,
  modelOptions,
}: MessageModelPillProps) {
  const [isOpen, setIsOpen] = useState(false);

  const {
    selectedModelId,
    modelId: resolvedModelId,
    totalMessageCost,
    totalMessageUsage,
    lastStepUsage,
    stepBreakdown,
    tps,
    ttftMs,
    avgTtftMs,
    totalTtftMs,
  } = metadata ?? {};

  const stepSpeedSummary =
    stepBreakdown && stepBreakdown.length > 0
      ? aggregateTurnSpeedFromSteps(stepBreakdown)
      : null;

  const turnTtftMs =
    typeof ttftMs === "number" && Number.isFinite(ttftMs) && ttftMs >= 0
      ? ttftMs
      : (stepSpeedSummary?.firstStepTtftMs ?? null);
  const turnAvgTtftMs =
    typeof avgTtftMs === "number" &&
    Number.isFinite(avgTtftMs) &&
    avgTtftMs >= 0
      ? avgTtftMs
      : (stepSpeedSummary?.avgTtftMs ?? null);
  const turnTotalTtftMs =
    typeof totalTtftMs === "number" &&
    Number.isFinite(totalTtftMs) &&
    totalTtftMs >= 0
      ? totalTtftMs
      : (stepSpeedSummary?.totalTtftMs ?? null);

  const effectiveTps =
    stepSpeedSummary?.decodeTokPerSec ??
    (typeof tps === "number" && Number.isFinite(tps) && tps > 0 ? tps : null);
  const formattedTps = formatDecodeSpeed(effectiveTps);
  const showSpeedRow = Boolean(formattedTps) || turnTtftMs !== null;
  const hasMultiStepTtft =
    Boolean(stepBreakdown && stepBreakdown.length > 1) &&
    turnAvgTtftMs !== null;

  const stepAggregatedUsage =
    stepBreakdown && stepBreakdown.length > 0
      ? stepBreakdown.reduce(
          (acc, step) => {
            const u = step.usage;
            if (!u) return acc;
            const input = u.inputTokens ?? 0;
            const output = u.outputTokens ?? 0;
            const cacheRead =
              u.inputTokenDetails?.cacheReadTokens ?? u.cachedInputTokens ?? 0;
            const cacheWrite = u.inputTokenDetails?.cacheWriteTokens ?? 0;
            const reasoning =
              u.outputTokenDetails?.reasoningTokens ?? u.reasoningTokens ?? 0;
            const total = u.totalTokens ?? input + output;
            return {
              inputTokens: acc.inputTokens + input,
              outputTokens: acc.outputTokens + output,
              cacheReadTokens: acc.cacheReadTokens + cacheRead,
              cacheWriteTokens: acc.cacheWriteTokens + cacheWrite,
              reasoningTokens: acc.reasoningTokens + reasoning,
              totalTokens: acc.totalTokens + total,
            };
          },
          {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 0,
          },
        )
      : undefined;

  const rawUsage = totalMessageUsage ?? lastStepUsage;
  const useStepAggregate = Boolean(
    stepAggregatedUsage &&
    stepAggregatedUsage.inputTokens > 0 &&
    stepAggregatedUsage.inputTokens >= (rawUsage?.inputTokens ?? 0),
  );
  const effectiveInputTokens = useStepAggregate
    ? (stepAggregatedUsage?.inputTokens ?? 0)
    : (rawUsage?.inputTokens ?? stepAggregatedUsage?.inputTokens ?? 0);
  const effectiveOutputTokens = useStepAggregate
    ? (stepAggregatedUsage?.outputTokens ?? 0)
    : (rawUsage?.outputTokens ?? stepAggregatedUsage?.outputTokens ?? 0);
  const effectiveCacheReadTokens = useStepAggregate
    ? (stepAggregatedUsage?.cacheReadTokens ?? 0)
    : (rawUsage?.inputTokenDetails?.cacheReadTokens ??
      rawUsage?.cachedInputTokens ??
      stepAggregatedUsage?.cacheReadTokens ??
      0);
  const effectiveCacheWriteTokens = useStepAggregate
    ? (stepAggregatedUsage?.cacheWriteTokens ?? 0)
    : (rawUsage?.inputTokenDetails?.cacheWriteTokens ??
      stepAggregatedUsage?.cacheWriteTokens ??
      0);
  const effectiveReasoningTokens = useStepAggregate
    ? (stepAggregatedUsage?.reasoningTokens ?? 0)
    : (rawUsage?.outputTokenDetails?.reasoningTokens ??
      rawUsage?.reasoningTokens ??
      stepAggregatedUsage?.reasoningTokens ??
      0);
  const totalTokens = useStepAggregate
    ? (stepAggregatedUsage?.totalTokens ??
      effectiveInputTokens + effectiveOutputTokens)
    : (rawUsage?.totalTokens ??
      (effectiveInputTokens + effectiveOutputTokens > 0
        ? effectiveInputTokens + effectiveOutputTokens
        : (stepAggregatedUsage?.totalTokens ?? 0)));

  // Uncached input = full-price input tokens (in minus any cache read/write).
  const effectiveUncachedInputTokens = Math.max(
    0,
    effectiveInputTokens - effectiveCacheReadTokens - effectiveCacheWriteTokens,
  );

  const usageCostUnverified =
    metadata?.usageCostUnverified === true ||
    stepBreakdown?.some((step) => step.usageCostUnverified === true) === true;
  const hasDirectCost =
    isValidDisplayCost(totalMessageCost) &&
    (!usageCostUnverified || totalMessageCost > 0);

  if (
    !selectedModelId &&
    !resolvedModelId &&
    totalTokens === 0 &&
    !hasDirectCost
  ) {
    return null;
  }

  const selectedOption = selectedModelId
    ? modelOptions.find((o) => o.id === selectedModelId)
    : undefined;
  const resolvedOption = resolvedModelId
    ? modelOptions.find((o) => o.id === resolvedModelId)
    : undefined;

  const option = selectedOption ?? resolvedOption;
  const displayLabel =
    option?.shortLabel ??
    option?.label ??
    selectedModelId ??
    resolvedModelId ??
    "Agent";

  const provider =
    option?.provider ??
    getProviderFromModelId(selectedModelId ?? resolvedModelId ?? "");

  const shortLabel = option
    ? (option.shortLabel ?? stripProviderPrefix(option.label, provider))
    : displayLabel;

  // Explicitly invalid historical costs are evidence of failed accounting,
  // not missing legacy data that can be reconstructed from today's catalog.
  const invalidHistoricalCost =
    (totalMessageCost !== undefined && !isValidDisplayCost(totalMessageCost)) ||
    stepBreakdown?.some(
      (step) => step.cost !== undefined && !isValidDisplayCost(step.cost),
    ) === true;

  // Price per-step whenever stepBreakdown is available so multi-step summed
  // input tokens never falsely trigger single-step context pricing tiers.
  const perStepEstimatedCost =
    !hasDirectCost &&
    !usageCostUnverified &&
    !invalidHistoricalCost &&
    stepBreakdown &&
    stepBreakdown.length > 0
      ? stepBreakdown.reduce<number | undefined>((sum, step) => {
          if (sum === undefined) return undefined;
          if (isValidDisplayCost(step.cost)) {
            const next = sum + step.cost;
            return isValidDisplayCost(next) ? next : undefined;
          }
          if (
            !step.usage ||
            (step.usage.inputTokens === undefined &&
              step.usage.outputTokens === undefined)
          )
            return undefined;
          const stepOption = step.modelId
            ? modelOptions.find((o) => o.id === step.modelId)
            : option;
          const stepCost = stepOption?.cost
            ? estimateModelUsageCost(
                {
                  inputTokens: step.usage.inputTokens ?? 0,
                  cachedInputTokens:
                    step.usage.inputTokenDetails?.cacheReadTokens ??
                    step.usage.cachedInputTokens ??
                    0,
                  cacheWriteInputTokens:
                    step.usage.inputTokenDetails?.cacheWriteTokens ?? 0,
                  outputTokens: step.usage.outputTokens ?? 0,
                },
                stepOption.cost,
              )
            : undefined;
          if (!isValidDisplayCost(stepCost)) return undefined;
          const next = sum + stepCost;
          return isValidDisplayCost(next) ? next : undefined;
        }, 0)
      : undefined;

  const singleTurnFallbackCost =
    !hasDirectCost &&
    !usageCostUnverified &&
    !invalidHistoricalCost &&
    !stepBreakdown?.length &&
    perStepEstimatedCost === undefined &&
    rawUsage &&
    (rawUsage.inputTokens !== undefined ||
      rawUsage.outputTokens !== undefined) &&
    option?.cost
      ? estimateModelUsageCost(
          {
            inputTokens: effectiveInputTokens,
            cachedInputTokens: effectiveCacheReadTokens,
            cacheWriteInputTokens: effectiveCacheWriteTokens,
            outputTokens: effectiveOutputTokens,
          },
          option.cost,
        )
      : undefined;

  const estimatedCost = perStepEstimatedCost ?? singleTurnFallbackCost;

  const displayCost = hasDirectCost
    ? (totalMessageCost as number)
    : isValidDisplayCost(estimatedCost)
      ? estimatedCost
      : undefined;

  const baseCostLabel = hasDirectCost
    ? usageCostUnverified
      ? "Recorded base model cost (lower bound)"
      : "Base model cost"
    : "Estimated base model cost";

  const hasBreakdown = Boolean(
    (stepBreakdown && stepBreakdown.length > 0) ||
    totalTokens > 0 ||
    displayCost !== undefined,
  );

  const fullModelLabel = option?.label ?? displayLabel;
  // The model name is the only flexible track. Cost/tokens and the provider
  // marker retain intrinsic width rather than clipping inside the trigger.
  const pill = (
    <span className="inline-grid grid-flow-col grid-cols-[auto_minmax(0,1fr)] min-w-0 max-w-[min(380px,100%)] items-center gap-0.5 rounded px-1 py-0.5 text-[11px] leading-tight text-muted-foreground/70 transition-colors hover:text-muted-foreground">
      <ProviderIcon provider={provider} className="size-3 shrink-0" />
      <span className="min-w-0 truncate" title={fullModelLabel}>
        {shortLabel}
      </span>
      {displayCost !== undefined ? (
        <>
          <span aria-hidden className="shrink-0 text-muted-foreground/40">
            ·
          </span>
          <span
            className="shrink-0 whitespace-nowrap tabular-nums font-medium text-foreground/80"
            title={`${baseCostLabel} before credit value adjustment`}
          >
            {formatCostUsd(displayCost)}
          </span>
        </>
      ) : null}
      {totalTokens > 0 && displayCost === undefined ? (
        <>
          <span aria-hidden className="shrink-0 text-muted-foreground/40">
            ·
          </span>
          <span className="shrink-0 whitespace-nowrap tabular-nums text-muted-foreground/80">
            {formatTokenCount(totalTokens)} tok
          </span>
        </>
      ) : null}
    </span>
  );

  if (!hasBreakdown) {
    return pill;
  }

  return (
    <Popover open={isOpen} onOpenChange={setIsOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="min-w-min max-w-full cursor-pointer rounded transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          aria-label={`Show usage breakdown for ${fullModelLabel}${displayCost !== undefined ? `, ${formatCostUsd(displayCost)} ${baseCostLabel.toLowerCase()} before credit value adjustment` : totalTokens > 0 ? `, ${formatTokenCount(totalTokens)} tokens` : ""}`}
        >
          {pill}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="top"
        className="w-80 p-3 shadow-lg border border-border/80 bg-popover"
      >
        <div className="mb-2 flex items-center justify-between">
          <span className="text-xs font-semibold">Turn Usage</span>
          {displayCost !== undefined && (
            <div className="text-right">
              <span className="text-xs tabular-nums font-semibold">
                {formatCostUsd(displayCost)}
              </span>
              <div
                className="text-[10px] text-muted-foreground"
                title="Before credit value adjustment"
              >
                {baseCostLabel}
              </div>
            </div>
          )}
        </div>
        <div className="mb-2 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground tabular-nums">
          <span>in {formatTokenCount(effectiveInputTokens)}</span>
          <span>uncached {formatTokenCount(effectiveUncachedInputTokens)}</span>
          <span>out {formatTokenCount(effectiveOutputTokens)}</span>
          {Boolean(effectiveReasoningTokens) && (
            <span>reasoning {formatTokenCount(effectiveReasoningTokens)}</span>
          )}
          {Boolean(effectiveCacheReadTokens) && (
            <span>cached {formatTokenCount(effectiveCacheReadTokens)}</span>
          )}
          {Boolean(effectiveCacheWriteTokens) && (
            <span>
              cache write {formatTokenCount(effectiveCacheWriteTokens)}
            </span>
          )}
          {turnTtftMs !== null &&
            (() => {
              const turnHasHiddenReasoning = Boolean(
                stepBreakdown?.some((s) => s.includesHiddenReasoning),
              );
              if (!hasMultiStepTtft && !turnHasHiddenReasoning) {
                return <span>ttft {formatTtft(turnTtftMs)}</span>;
              }
              return (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="cursor-help underline decoration-dotted decoration-muted-foreground/50 underline-offset-2">
                      ttft {formatTtft(turnTtftMs)}
                    </span>
                  </TooltipTrigger>
                  <TooltipContent
                    side="top"
                    className="text-[11px] tabular-nums"
                  >
                    {hasMultiStepTtft ? (
                      <>
                        First token: {formatTtft(turnTtftMs)} · Avg per step:{" "}
                        {formatTtft(turnAvgTtftMs)}
                        {turnTotalTtftMs !== null
                          ? ` · Total prefill wait: ${formatTtft(turnTotalTtftMs)}`
                          : ""}
                        {turnHasHiddenReasoning
                          ? " · Time to first visible token (includes hidden reasoning)"
                          : ""}
                      </>
                    ) : (
                      "Time to first visible token (includes hidden reasoning)"
                    )}
                  </TooltipContent>
                </Tooltip>
              );
            })()}
          {showSpeedRow && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="cursor-help underline decoration-dotted decoration-muted-foreground/50 underline-offset-2">
                  speed {formattedTps ?? "—"}
                </span>
              </TooltipTrigger>
              <TooltipContent side="top" className="text-[11px]">
                Pure LLM decode speed (excludes TTFT &amp; tool execution)
              </TooltipContent>
            </Tooltip>
          )}
        </div>
        {stepBreakdown && stepBreakdown.length > 0 && (
          <div className="max-h-64 overflow-y-auto">
            {stepBreakdown.map((step, idx) => (
              <StepBreakdownRow
                key={`${step.stepNumber}-${idx}`}
                step={step}
                modelOptions={modelOptions}
              />
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
