"use client";

import { formatTokens } from "@entry-agents/shared";
import { BrushCleaning, ChevronLeft, Loader2 } from "lucide-react";
import { useMemo } from "react";
import type { WebAgentUIMessage } from "@/app/types";
import {
  type ContextSegment,
  type SessionUsageTotals,
  deriveContextWindowBreakdown,
  formatCostUsd,
  formatPercentDisplay,
  formatShare,
} from "@/app/sessions/[sessionId]/chats/[chatId]/workspace/context-usage-model";
import { useCompactionThreshold } from "@/hooks/use-compaction-threshold";
import type { ModelOption } from "@/lib/model-options";
import { cn } from "@/lib/utils";

export interface ModelSelectorContextInfo {
  modelName: string;
  usedTokens: number;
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
    if (view.max <= 0) {
      return null;
    }
    const compactionCount = messages.filter(
      (m) => m.metadata?.isCompactionNotice,
    ).length;
    return {
      modelName: view.modelName,
      usedTokens: view.total,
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

const SEGMENT_OPACITIES = [
  "bg-foreground/85",
  "bg-foreground/60",
  "bg-foreground/42",
  "bg-foreground/28",
  "bg-foreground/18",
];

export function ModelSelectorContextView({
  info,
  onBack,
  onClose,
}: {
  info: ModelSelectorContextInfo;
  onBack: () => void;
  onClose?: () => void;
}) {
  const pctDisplay = formatPercentDisplay(info.pct);
  const clampedPct = Math.max(0, Math.min(100, info.pct));
  const isCritical = clampedPct >= 90;
  const totalCacheTokens =
    info.sessionTotals.cacheReadTokens + info.sessionTotals.cacheWriteTokens;
  const totalOutputTokens =
    info.sessionTotals.outputTokens + info.sessionTotals.reasoningTokens;

  return (
    <div className="p-2">
      <div className="flex items-center justify-between gap-2 px-1">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1 rounded-lg px-1 py-1 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/60 cursor-pointer"
        >
          <ChevronLeft
            className="size-3.5 text-muted-foreground"
            strokeWidth={1.75}
          />
          <span>Context</span>
        </button>
        <span className="truncate font-mono text-[11px] text-muted-foreground tabular-nums">
          {pctDisplay}% · {formatTokens(info.usedTokens)} /{" "}
          {formatTokens(info.maxTokens)}
        </span>
      </div>

      <div className="mt-2 space-y-2.5 px-2 pb-1 text-xs">
        <div className="space-y-1.5">
          <div className="flex items-baseline justify-between gap-2">
            <span className="truncate font-medium text-foreground">
              {info.modelName || "Context window"}
            </span>
          </div>

          <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-foreground/[0.08]">
            {info.detailed && info.segments.length > 0 ? (
              info.segments.map((seg, idx) => {
                const segPct =
                  info.maxTokens > 0
                    ? Math.max(0, (seg.tokens / info.maxTokens) * 100)
                    : 0;
                if (segPct <= 0) return null;
                return (
                  <div
                    key={seg.name}
                    className={cn(
                      "h-full transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
                      SEGMENT_OPACITIES[idx % SEGMENT_OPACITIES.length],
                    )}
                    style={{ width: `${segPct}%` }}
                    title={`${seg.name}: ${formatTokens(seg.tokens)}`}
                  />
                );
              })
            ) : (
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
            )}
          </div>
        </div>

        <div className="space-y-1 text-[11.5px]">
          {info.detailed && info.segments.length > 0
            ? info.segments.map((seg, idx) => (
                <div
                  key={seg.name}
                  className="flex items-center justify-between gap-2 text-muted-foreground"
                >
                  <span className="flex min-w-0 items-center gap-1.5 truncate">
                    <span
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        SEGMENT_OPACITIES[idx % SEGMENT_OPACITIES.length],
                      )}
                      aria-hidden="true"
                    />
                    <span className="truncate">{seg.name}</span>
                  </span>
                  <span className="shrink-0 font-mono text-foreground/90 tabular-nums">
                    {formatTokens(seg.tokens)} (
                    {formatShare(seg.tokens, info.maxTokens)})
                  </span>
                </div>
              ))
            : null}

          <div className="flex items-center justify-between gap-2 text-muted-foreground">
            <span>Free space</span>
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

        <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 border-t border-border/60 pt-2 text-[11px]">
          <div className="flex items-center justify-between gap-1">
            <span className="text-muted-foreground">Total input</span>
            <span className="font-mono text-foreground tabular-nums">
              {formatTokens(info.sessionTotals.totalInputTokens)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-1">
            <span className="text-muted-foreground">Total cache</span>
            <span className="font-mono text-foreground tabular-nums">
              {formatTokens(totalCacheTokens)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-1">
            <span className="text-muted-foreground">Output</span>
            <span className="font-mono text-foreground tabular-nums">
              {formatTokens(totalOutputTokens)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-1">
            <span className="text-muted-foreground">Cache hit</span>
            <span className="font-mono text-foreground tabular-nums">
              {info.sessionTotals.cacheHitRate !== null
                ? `${info.sessionTotals.cacheHitRate}%`
                : "—"}
            </span>
          </div>
          <div className="flex items-center justify-between gap-1">
            <span className="text-muted-foreground">Compactions</span>
            <span className="font-mono text-foreground tabular-nums">
              {info.compactionCount}
            </span>
          </div>
          <div className="flex items-center justify-between gap-1">
            <span className="text-muted-foreground">Cost</span>
            <span className="font-mono text-foreground tabular-nums">
              {formatCostUsd(info.sessionTotals.costUsd)}
            </span>
          </div>
        </div>

        {info.onCompact ? (
          <div className="border-t border-border/50 pt-2">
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
