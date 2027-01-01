"use client";

import { formatTokens } from "@entry-agents/shared";
import { BrushCleaning, ChevronLeft, Loader2 } from "lucide-react";
import { useMemo, type Ref } from "react";
import type { WebAgentUIMessage } from "@/app/types";
import {
  type ContextSegment,
  type ContextUsageProvenance,
  contextEstimateDescription,
  type SessionUsageTotals,
  deriveContextWindowBreakdown,
  getSessionCostDisplay,
  formatCacheWriteTotal,
  cacheWriteTotalDescription,
  formatPercentDisplay,
  formatShare,
} from "@/app/sessions/[sessionId]/chats/[chatId]/workspace/context-usage-model";
import { useCompactionThreshold } from "@/hooks/use-compaction-threshold";
import type { ModelOption } from "@/lib/model-options";
import { cn } from "@/lib/utils";

export interface ModelSelectorContextInfo {
  modelName: string;
  provenance: ContextUsageProvenance;
  usedTokens: number;
  currentUsageAvailable: boolean;
  contextLimitAvailable: boolean;
  maxTokens: number;
  freeTokens: number;
  bufferTokens: number;
  pct: number;
  warn: boolean;
  segments: ContextSegment[];
  detailed: boolean;
  sessionTotals: SessionUsageTotals;
  compactionCount: number;
  messageCount: number;
  onCompact?: () => void;
  isCompacting?: boolean;
  isBusy?: boolean;
}

export function useModelSelectorContextInfo({
  messages,
  modelId,
  modelOptions,
  contextLimit,
  onCompact,
  isCompacting,
  isBusy,
}: {
  messages: WebAgentUIMessage[];
  modelId: string;
  modelOptions: ModelOption[];
  contextLimit?: number | null;
  onCompact?: () => void;
  isCompacting?: boolean;
  isBusy?: boolean;
}): ModelSelectorContextInfo | null {
  const userCompactionThreshold = useCompactionThreshold();

  return useMemo(() => {
    const view = deriveContextWindowBreakdown(
      messages,
      modelId,
      modelOptions,
      contextLimit,
      userCompactionThreshold,
    );
    if (!view.modelId) {
      return null;
    }
    const compactionCount = messages.filter(
      (m) => m.metadata?.isCompactionNotice,
    ).length;
    return {
      modelName: view.modelName,
      provenance: view.provenance,
      usedTokens: view.total,
      currentUsageAvailable: view.total > 0 && view.max > 0,
      contextLimitAvailable: view.max > 0,
      maxTokens: view.max,
      freeTokens: view.free,
      bufferTokens: view.buffer,
      pct: view.pct,
      warn: view.warn,
      segments: view.segments,
      detailed: view.detailed,
      sessionTotals: view.sessionTotals,
      compactionCount,
      messageCount: messages.length,
      onCompact,
      isCompacting,
      isBusy,
    };
  }, [
    messages,
    modelId,
    modelOptions,
    contextLimit,
    userCompactionThreshold,
    onCompact,
    isCompacting,
    isBusy,
  ]);
}

export function ContextRingIcon({
  pct,
  warn,
  className,
}: {
  pct: number;
  warn?: boolean;
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={16}
      height={16}
      aria-hidden="true"
      className={cn(
        "shrink-0",
        warn ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground",
        className,
      )}
    >
      <circle
        cx="8"
        cy="8"
        r="6"
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.22}
        strokeWidth={1.25}
      />
      <circle
        cx="8"
        cy="8"
        r="6"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        pathLength={100}
        strokeDasharray={`${Math.max(2, Math.min(100, pct))} 100`}
        transform="rotate(-90 8 8)"
      />
    </svg>
  );
}

export function ModelSelectorContextView({
  info,
  onBack,
  onClose,
  backRef,
}: {
  info: ModelSelectorContextInfo;
  onBack: () => void;
  onClose?: () => void;
  backRef?: Ref<HTMLButtonElement>;
}) {
  const estimate = contextEstimateDescription(info.provenance);
  const pctDisplay = formatPercentDisplay(info.pct);
  const clampedPct = Math.max(0, Math.min(100, info.pct));
  const isCritical = clampedPct >= 90;
  const cost = getSessionCostDisplay(info.sessionTotals);
  const costRow = (
    <div
      title={cost.title}
      className="col-span-2 flex items-center justify-between gap-2 rounded-lg border border-border/50 bg-muted/25 px-2.5 py-1.5 text-[11px]"
    >
      <span className="min-w-0 text-muted-foreground">{cost.label}</span>
      <span className="shrink-0 font-mono font-medium tabular-nums text-foreground">
        {cost.value}
      </span>
    </div>
  );

  return (
    <div className="p-2.5">
      <div className="flex items-center justify-between gap-2">
        <button
          ref={backRef}
          type="button"
          aria-label="Back to model selection"
          onClick={onBack}
          className="inline-flex min-h-7 items-center gap-1 rounded-lg px-1 py-1 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/60 cursor-pointer"
        >
          <ChevronLeft
            className="size-3.5 text-muted-foreground"
            strokeWidth={1.75}
          />
          <span>Context</span>
        </button>
        <span className="truncate text-[11px] font-medium text-muted-foreground">
          {info.modelName || "Context window"}
        </span>
      </div>

      <div className="mt-2 space-y-3 px-1 pb-0.5 text-xs">
        {info.currentUsageAvailable ? (
          <div className="space-y-1.5">
            <div className="flex items-baseline justify-between gap-2 tabular-nums">
              <span className="text-sm font-semibold text-foreground">
                {estimate ? "~" : ""}
                {pctDisplay}%
              </span>
              <span className="font-mono text-[11px] text-muted-foreground">
                {formatTokens(info.usedTokens)} / {formatTokens(info.maxTokens)}
              </span>
            </div>

            {estimate && (
              <p className="min-w-0 break-words [overflow-wrap:anywhere] text-[11px] text-muted-foreground">
                {estimate}
              </p>
            )}
            <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-foreground/[0.08]">
              <div
                className={cn(
                  "h-full rounded-full transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
                  isCritical
                    ? "bg-red-500"
                    : info.warn
                      ? "bg-amber-500"
                      : "bg-foreground/75",
                )}
                style={{ width: `${clampedPct}%` }}
              />
            </div>

            <div className="space-y-1 pt-1 text-[11px]">
              <div className="flex items-center justify-between gap-2 text-muted-foreground">
                <span>{estimate ? "Estimated free space" : "Free space"}</span>
                <span className="font-mono text-foreground/90 tabular-nums">
                  {formatTokens(info.freeTokens)} (
                  {formatShare(info.freeTokens, info.maxTokens)})
                </span>
              </div>
              {info.bufferTokens > 0 ? (
                <div className="flex items-center justify-between gap-2 text-muted-foreground">
                  <span>Autocompact buffer</span>
                  <span className="font-mono text-foreground/90 tabular-nums">
                    {formatTokens(info.bufferTokens)} (
                    {formatShare(info.bufferTokens, info.maxTokens)})
                  </span>
                </div>
              ) : null}
            </div>
          </div>
        ) : (
          <p
            role="status"
            className="min-w-0 break-words [overflow-wrap:anywhere] text-muted-foreground"
          >
            {!info.contextLimitAvailable
              ? `Context window unavailable. ${info.usedTokens > 0 ? `Last receipt: ${formatTokens(info.usedTokens)} tokens. ` : ""}${estimate ?? ""}`
              : "Awaiting context usage from a completed model step."}
          </p>
        )}

        {info.sessionTotals.totalTokens > 0 ? (
          <div className="grid grid-cols-2 gap-1.5 border-t border-border/60 pt-2.5 text-[11px]">
            <div className="rounded-lg border border-border/50 bg-muted/25 px-2.5 py-1.5">
              <div className="text-muted-foreground">Total input</div>
              <div className="mt-0.5 font-mono font-medium text-foreground tabular-nums">
                {formatTokens(info.sessionTotals.totalInputTokens)}
              </div>
            </div>
            <div className="rounded-lg border border-border/50 bg-muted/25 px-2.5 py-1.5">
              <div className="text-muted-foreground">Cache read</div>
              <div className="mt-0.5 font-mono font-medium text-foreground tabular-nums">
                {formatTokens(info.sessionTotals.cacheReadTokens)}
              </div>
            </div>
            <div
              title={cacheWriteTotalDescription(info.sessionTotals)}
              className="rounded-lg border border-border/50 bg-muted/25 px-2.5 py-1.5"
            >
              <div className="text-muted-foreground">Cache write</div>
              <div className="mt-0.5 font-mono font-medium text-foreground tabular-nums">
                {formatCacheWriteTotal(info.sessionTotals)}
              </div>
            </div>
            <div className="rounded-lg border border-border/50 bg-muted/25 px-2.5 py-1.5">
              <div className="text-muted-foreground">Total tokens</div>
              <div className="mt-0.5 font-mono font-medium text-foreground tabular-nums">
                {formatTokens(info.sessionTotals.totalTokens)}
              </div>
            </div>
            <div className="rounded-lg border border-border/50 bg-muted/25 px-2.5 py-1.5">
              <div className="text-muted-foreground">Output</div>
              <div className="mt-0.5 font-mono font-medium text-foreground tabular-nums">
                {formatTokens(info.sessionTotals.outputTokens)}
              </div>
            </div>
            <div className="rounded-lg border border-border/50 bg-muted/25 px-2.5 py-1.5">
              <div className="text-muted-foreground">Reasoning</div>
              <div className="mt-0.5 font-mono font-medium text-foreground tabular-nums">
                {formatTokens(info.sessionTotals.reasoningTokens)}
              </div>
            </div>
            <div className="rounded-lg border border-border/50 bg-muted/25 px-2.5 py-1.5">
              <div className="text-muted-foreground">Cache hit</div>
              <div className="mt-0.5 font-mono font-medium text-foreground tabular-nums">
                {info.sessionTotals.cacheHitRate !== null
                  ? `${info.sessionTotals.cacheHitRate}%`
                  : "—"}
              </div>
            </div>
            <div className="rounded-lg border border-border/50 bg-muted/25 px-2.5 py-1.5">
              <div className="text-muted-foreground">Compactions</div>
              <div className="mt-0.5 font-mono font-medium text-foreground tabular-nums">
                {info.compactionCount}
              </div>
            </div>
            {costRow}
          </div>
        ) : (
          <>
            <p className="text-muted-foreground">
              No recorded token usage yet.
            </p>
            {info.sessionTotals.costUnverified ||
            info.sessionTotals.costUsd !== undefined
              ? costRow
              : null}
          </>
        )}

        {info.onCompact ? (
          <div className="pt-0.5">
            <button
              type="button"
              disabled={
                info.isCompacting || info.isBusy || info.messageCount < 2
              }
              onClick={() => {
                info.onCompact?.();
                onClose?.();
              }}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-border/70 bg-muted/40 px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted/70 disabled:pointer-events-none disabled:opacity-45 cursor-pointer"
            >
              {info.isCompacting ? (
                <Loader2 className="size-3.5 animate-spin" strokeWidth={1.75} />
              ) : (
                <BrushCleaning className="size-3.5" strokeWidth={1.6} />
              )}
              <span>
                {info.isCompacting ? "Compacting" : "Compact conversation"}
              </span>
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
