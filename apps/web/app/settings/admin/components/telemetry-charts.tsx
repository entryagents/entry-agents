"use client";

import { useMemo, useState } from "react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type {
  AdminTelemetryWindow,
  TelemetryTimeBucket,
} from "@/lib/db/admin-telemetry";

const formatFullTokens = (value: number) =>
  Math.round(value).toLocaleString("en-US");

export function formatUsd(amount: number): string {
  if (amount >= 100)
    return `$${amount.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  if (amount >= 1) return `$${amount.toFixed(2)}`;
  if (amount >= 0.01) return `$${amount.toFixed(3)}`;
  return `$${amount.toFixed(4)}`;
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatAgeSeconds(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m ${seconds % 60}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

type ChartMetric = "tokens" | "runs" | "spend";

const VIEW_W = 860;
const VIEW_H = 224;
const PAD_L = 78;
const PAD_R = 16;
const PAD_T = 16;
const PAD_B = 28;
const PLOT_W = VIEW_W - PAD_L - PAD_R;
const PLOT_H = VIEW_H - PAD_T - PAD_B;

function formatAxisTick(value: number, metric: ChartMetric): string {
  if (metric === "spend") return formatUsd(value);
  return formatFullTokens(value);
}

export function TelemetryTimeSeriesPanel({
  buckets,
  window,
}: {
  buckets: TelemetryTimeBucket[];
  window: AdminTelemetryWindow;
}) {
  const [metric, setMetric] = useState<ChartMetric>("tokens");
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const stats = useMemo(() => {
    const values = buckets.map((b) => {
      if (metric === "runs") return b.runs;
      if (metric === "spend") return b.spendUsd;
      return b.inputTokens + b.outputTokens;
    });
    const maxValue = Math.max(1, ...values);
    const totalTokens = buckets.reduce(
      (sum, b) => sum + b.inputTokens + b.outputTokens,
      0,
    );
    const totalInput = buckets.reduce((sum, b) => sum + b.inputTokens, 0);
    const totalCached = buckets.reduce(
      (sum, b) => sum + b.cachedInputTokens,
      0,
    );
    const totalRuns = buckets.reduce((sum, b) => sum + b.runs, 0);
    const totalFailures = buckets.reduce((sum, b) => sum + b.failures, 0);
    const totalSpend = buckets.reduce((sum, b) => sum + b.spendUsd, 0);
    const cacheHitPct =
      totalInput > 0 ? Math.round((totalCached / totalInput) * 1000) / 10 : 0;
    const successPct =
      totalRuns > 0
        ? Math.round(((totalRuns - totalFailures) / totalRuns) * 1000) / 10
        : 100;

    return {
      values,
      maxValue,
      totalTokens,
      totalCached,
      totalRuns,
      totalFailures,
      totalSpend,
      cacheHitPct,
      successPct,
    };
  }, [buckets, metric]);

  const activeBucket =
    hoveredIdx !== null ? buckets[hoveredIdx] : buckets[buckets.length - 1];

  const yTicks = [0, 0.5, 1].map((ratio) => ({
    y: PAD_T + PLOT_H * (1 - ratio),
    value: stats.maxValue * ratio,
  }));

  const count = Math.max(1, buckets.length);
  const stepX = PLOT_W / count;
  const barW = Math.max(4, Math.min(26, stepX * 0.58));

  const coords = buckets.map((b, i) => {
    const val = stats.values[i] ?? 0;
    const cx = PAD_L + i * stepX + stepX / 2;
    const cy = PAD_T + PLOT_H * (1 - val / stats.maxValue);
    return { cx, cy, val, b };
  });

  const linePoints = coords
    .map((c) => `${c.cx.toFixed(1)},${c.cy.toFixed(1)}`)
    .join(" ");

  const areaPath =
    coords.length > 0
      ? [
          `M ${coords[0]!.cx.toFixed(1)} ${(PAD_T + PLOT_H).toFixed(1)}`,
          ...coords.map((c) => `L ${c.cx.toFixed(1)} ${c.cy.toFixed(1)}`),
          `L ${coords[coords.length - 1]!.cx.toFixed(1)} ${(PAD_T + PLOT_H).toFixed(1)}`,
          "Z",
        ].join(" ")
      : "";

  const xLabelStep = Math.max(1, Math.ceil(buckets.length / 8));

  return (
    <Card className="rounded-xl border-border/70">
      <CardHeader className="pb-3">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <CardTitle className="text-base font-medium">
              Traffic, cache &amp; execution
            </CardTitle>
            <CardDescription className="text-xs">
              Time-bucketed telemetry across {window}
            </CardDescription>
          </div>

          <div className="flex flex-wrap items-center gap-4">
            {/* Inline KPI strip */}
            <div className="flex flex-wrap items-center gap-4 text-xs">
              {metric === "tokens" ? (
                <>
                  <div className="flex flex-col">
                    <span className="text-muted-foreground">Total tokens</span>
                    <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                      {formatFullTokens(stats.totalTokens)}
                    </span>
                  </div>
                  <div className="flex flex-col">
                    <span className="text-muted-foreground">Cache hit</span>
                    <span className="font-mono text-sm font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                      {stats.cacheHitPct}%
                    </span>
                  </div>
                </>
              ) : metric === "runs" ? (
                <>
                  <div className="flex flex-col">
                    <span className="text-muted-foreground">Total turns</span>
                    <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                      {stats.totalRuns.toLocaleString("en-US")}
                    </span>
                  </div>
                  <div className="flex flex-col">
                    <span className="text-muted-foreground">Success rate</span>
                    <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                      {stats.successPct}%
                    </span>
                  </div>
                </>
              ) : (
                <div className="flex flex-col">
                  <span className="text-muted-foreground">Window spend</span>
                  <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                    {formatUsd(stats.totalSpend)}
                  </span>
                </div>
              )}
            </div>

            <div className="flex items-center gap-1 rounded-lg border border-border/80 bg-muted/20 p-0.5 text-xs">
              {(
                [
                  { id: "tokens", label: "Tokens & cache" },
                  { id: "runs", label: "Runs & errors" },
                  { id: "spend", label: "Spend" },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setMetric(tab.id)}
                  className={`rounded-md px-2.5 py-1 font-medium transition-colors duration-150 ${
                    metric === tab.id
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-3">
        {activeBucket ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs">
            <span className="font-medium text-foreground">
              {activeBucket.label}
            </span>
            <div className="flex flex-wrap items-center gap-4 font-mono tabular-nums text-muted-foreground">
              <span>Runs: {activeBucket.runs.toLocaleString("en-US")}</span>
              <span
                className={
                  activeBucket.failures > 0
                    ? "font-medium text-destructive"
                    : ""
                }
              >
                Failed: {activeBucket.failures.toLocaleString("en-US")}
              </span>
              <span>
                In: {formatFullTokens(activeBucket.inputTokens)} (
                {formatFullTokens(activeBucket.cachedInputTokens)} cached)
              </span>
              <span>Out: {formatFullTokens(activeBucket.outputTokens)}</span>
              <span className="text-foreground">
                {formatUsd(activeBucket.spendUsd)}
              </span>
            </div>
          </div>
        ) : null}

        <div className="w-full overflow-x-auto">
          <svg
            viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
            className="h-[224px] w-full min-w-[520px] select-none"
            role="img"
            aria-label="Live telemetry time-series chart"
            onMouseLeave={() => setHoveredIdx(null)}
          >
            {/* Horizontal gridlines + Y-axis labels */}
            {yTicks.map((tick) => (
              <g key={tick.y}>
                <line
                  x1={PAD_L}
                  x2={VIEW_W - PAD_R}
                  y1={tick.y}
                  y2={tick.y}
                  stroke="currentColor"
                  strokeOpacity={0.09}
                  strokeDasharray={tick.value === 0 ? undefined : "3 3"}
                />
                <text
                  x={PAD_L - 10}
                  y={tick.y + 3.5}
                  textAnchor="end"
                  className="fill-muted-foreground font-mono text-[10px]"
                >
                  {formatAxisTick(tick.value, metric)}
                </text>
              </g>
            ))}

            {/* Subtle area under curve for spend */}
            {metric === "spend" && areaPath ? (
              <path d={areaPath} className="fill-emerald-500/12" />
            ) : null}

            {/* Bars + hit columns */}
            {coords.map(({ cx, val, b }, idx) => {
              const x = cx - barW / 2;
              const totalH =
                val > 0 ? Math.max(2, (val / stats.maxValue) * PLOT_H) : 1.5;
              const y = PAD_T + PLOT_H - totalH;
              const isHovered = hoveredIdx === idx;
              const totalTokens = b.inputTokens + b.outputTokens;
              const cachedH =
                metric === "tokens" && totalTokens > 0
                  ? Math.min(
                      totalH,
                      (b.cachedInputTokens / totalTokens) * totalH,
                    )
                  : 0;
              const failedH =
                metric === "runs" && b.runs > 0
                  ? Math.min(totalH, (b.failures / b.runs) * totalH)
                  : 0;

              return (
                <g
                  key={`${b.startsAt}-${idx}`}
                  onMouseEnter={() => setHoveredIdx(idx)}
                  className="cursor-pointer"
                >
                  <rect
                    x={PAD_L + idx * stepX}
                    y={PAD_T}
                    width={stepX}
                    height={PLOT_H + PAD_B}
                    fill="transparent"
                  />

                  {/* Vertical hover crosshair */}
                  {isHovered ? (
                    <line
                      x1={cx}
                      x2={cx}
                      y1={PAD_T}
                      y2={PAD_T + PLOT_H}
                      stroke="currentColor"
                      strokeOpacity={0.18}
                      strokeDasharray="2 2"
                    />
                  ) : null}

                  {metric !== "spend" ? (
                    <>
                      <rect
                        x={x}
                        y={y}
                        width={barW}
                        height={totalH}
                        rx={2.5}
                        className="fill-foreground/20 transition-opacity duration-150"
                        opacity={hoveredIdx === null || isHovered ? 1 : 0.45}
                      />
                      {cachedH > 0 ? (
                        <rect
                          x={x}
                          y={PAD_T + PLOT_H - cachedH}
                          width={barW}
                          height={Math.max(2, cachedH)}
                          rx={2.5}
                          className="fill-emerald-500/85"
                          opacity={hoveredIdx === null || isHovered ? 1 : 0.5}
                        />
                      ) : null}
                      {failedH > 0 ? (
                        <rect
                          x={x}
                          y={y}
                          width={barW}
                          height={Math.max(2, failedH)}
                          rx={2.5}
                          className="fill-destructive"
                        />
                      ) : null}
                    </>
                  ) : null}

                  {idx % xLabelStep === 0 || idx === buckets.length - 1 ? (
                    <text
                      x={cx}
                      y={VIEW_H - 8}
                      textAnchor="middle"
                      className="fill-muted-foreground font-mono text-[10px]"
                    >
                      {b.label}
                    </text>
                  ) : null}
                </g>
              );
            })}

            {/* Crisp trend line */}
            {linePoints ? (
              <polyline
                points={linePoints}
                fill="none"
                stroke={metric === "spend" ? "rgb(16 185 129)" : "currentColor"}
                strokeOpacity={metric === "spend" ? 0.9 : 0.4}
                strokeWidth={metric === "spend" ? 2 : 1.5}
                strokeLinejoin="round"
                strokeLinecap="round"
                className="pointer-events-none"
              />
            ) : null}

            {/* Active hover point */}
            {hoveredIdx !== null && coords[hoveredIdx] ? (
              <circle
                cx={coords[hoveredIdx]!.cx}
                cy={coords[hoveredIdx]!.cy}
                r={3.5}
                className={
                  metric === "spend"
                    ? "fill-emerald-500 stroke-background"
                    : "fill-foreground stroke-background"
                }
                strokeWidth={2}
              />
            ) : null}
          </svg>
        </div>

        <div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
          {metric === "tokens" && (
            <>
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-xs bg-foreground/25" />
                Total tokens
              </span>
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-xs bg-emerald-500/85" />
                Prompt cache hits
              </span>
            </>
          )}
          {metric === "runs" && (
            <>
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-xs bg-foreground/25" />
                Total turns
              </span>
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-xs bg-destructive" />
                Failed turns
              </span>
            </>
          )}
          {metric === "spend" && (
            <span className="flex items-center gap-1.5">
              <span className="size-2 rounded-xs bg-emerald-500" />
              USD billed cost
            </span>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

export function DistributionChips({
  entries,
  toneMap,
  emptyLabel = "None",
}: {
  entries: Array<{ label: string; count: number }>;
  toneMap?: Record<string, string>;
  emptyLabel?: string;
}) {
  const nonZero = entries.filter((e) => e.count > 0);
  if (nonZero.length === 0) {
    return <span className="text-xs text-muted-foreground">{emptyLabel}</span>;
  }

  return (
    <div className="flex flex-wrap gap-1.5">
      {nonZero.map((entry) => (
        <span
          key={entry.label}
          className={`inline-flex items-center gap-1.5 rounded-md border border-border/70 px-2 py-0.5 text-xs ${
            toneMap?.[entry.label] ?? "bg-muted/30 text-foreground"
          }`}
        >
          <span className="text-muted-foreground">{entry.label}</span>
          <span className="font-mono font-semibold tabular-nums">
            {entry.count.toLocaleString("en-US")}
          </span>
        </span>
      ))}
    </div>
  );
}
