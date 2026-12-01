"use client";

import { useMemo, useState } from "react";
import {
  Area,
  Bar,
  CartesianGrid,
  ComposedChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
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
  if (amount >= 100) {
    return `$${amount.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  }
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

interface ChartPoint {
  label: string;
  totalTokens: number;
  uncachedTokens: number;
  cachedTokens: number;
  inputTokens: number;
  outputTokens: number;
  runs: number;
  succeeded: number;
  failures: number;
  spendUsd: number;
}

function TelemetryTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: ChartPoint }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  const cachePct =
    row.inputTokens > 0
      ? Math.round((row.cachedTokens / row.inputTokens) * 1000) / 10
      : 0;

  return (
    <div className="min-w-[210px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-2 font-medium text-foreground">{row.label}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Total tokens</span>
          <span className="font-medium text-foreground">
            {formatFullTokens(row.totalTokens)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Cached input</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {formatFullTokens(row.cachedTokens)} ({cachePct}%)
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Output tokens</span>
          <span className="text-muted-foreground">
            {formatFullTokens(row.outputTokens)}
          </span>
        </div>
        <div className="my-1.5 border-t border-border/60" />
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Turns</span>
          <span className="text-foreground">
            {row.runs.toLocaleString("en-US")}
            {row.failures > 0 ? (
              <span className="ml-1.5 text-destructive">
                ({row.failures.toLocaleString("en-US")} failed)
              </span>
            ) : null}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Spend</span>
          <span className="font-medium text-foreground">
            {formatUsd(row.spendUsd)}
          </span>
        </div>
      </div>
    </div>
  );
}

export function TelemetryTimeSeriesPanel({
  buckets,
  window,
}: {
  buckets: TelemetryTimeBucket[];
  window: AdminTelemetryWindow;
}) {
  const [metric, setMetric] = useState<ChartMetric>("tokens");

  const { chartData, totals } = useMemo(() => {
    const rows: ChartPoint[] = buckets.map((b) => {
      const totalTokens = b.inputTokens + b.outputTokens;
      const cachedTokens = Math.min(totalTokens, b.cachedInputTokens);
      return {
        label: b.label,
        totalTokens,
        cachedTokens,
        uncachedTokens: Math.max(0, totalTokens - cachedTokens),
        inputTokens: b.inputTokens,
        outputTokens: b.outputTokens,
        runs: b.runs,
        succeeded: Math.max(0, b.runs - b.failures),
        failures: b.failures,
        spendUsd: b.spendUsd,
      };
    });

    const totalTokens = rows.reduce((s, r) => s + r.totalTokens, 0);
    const totalInput = rows.reduce((s, r) => s + r.inputTokens, 0);
    const totalCached = rows.reduce((s, r) => s + r.cachedTokens, 0);
    const totalRuns = rows.reduce((s, r) => s + r.runs, 0);
    const totalFailures = rows.reduce((s, r) => s + r.failures, 0);
    const totalSpend = rows.reduce((s, r) => s + r.spendUsd, 0);
    const cacheHitPct =
      totalInput > 0 ? Math.round((totalCached / totalInput) * 1000) / 10 : 0;
    const successPct =
      totalRuns > 0
        ? Math.round(((totalRuns - totalFailures) / totalRuns) * 1000) / 10
        : 100;

    return {
      chartData: rows,
      totals: {
        totalTokens,
        totalRuns,
        totalFailures,
        totalSpend,
        cacheHitPct,
        successPct,
      },
    };
  }, [buckets]);

  return (
    <Card className="rounded-xl border-border/70">
      <CardHeader className="pb-2">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <CardTitle className="text-base font-medium">
              Traffic, cache &amp; execution
            </CardTitle>
            <CardDescription className="text-xs">
              Time-bucketed telemetry across {window}
            </CardDescription>
          </div>

          <div className="flex flex-wrap items-center gap-5">
            <div className="flex flex-wrap items-center gap-5 text-xs">
              {metric === "tokens" ? (
                <>
                  <div className="flex flex-col">
                    <span className="text-muted-foreground">Total tokens</span>
                    <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                      {formatFullTokens(totals.totalTokens)}
                    </span>
                  </div>
                  <div className="flex flex-col">
                    <span className="text-muted-foreground">Cache hit</span>
                    <span className="font-mono text-sm font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                      {totals.cacheHitPct}%
                    </span>
                  </div>
                </>
              ) : metric === "runs" ? (
                <>
                  <div className="flex flex-col">
                    <span className="text-muted-foreground">Total turns</span>
                    <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                      {totals.totalRuns.toLocaleString("en-US")}
                    </span>
                  </div>
                  <div className="flex flex-col">
                    <span className="text-muted-foreground">Success rate</span>
                    <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                      {totals.successPct}%
                    </span>
                  </div>
                </>
              ) : (
                <div className="flex flex-col">
                  <span className="text-muted-foreground">Window spend</span>
                  <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                    {formatUsd(totals.totalSpend)}
                  </span>
                </div>
              )}
            </div>

            <div className="flex items-center gap-0.5 rounded-lg border border-border/80 bg-muted/25 p-0.5 text-xs">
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

      <CardContent className="space-y-3 pt-2">
        <div className="h-[260px] w-full">
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart
              data={chartData}
              margin={{ top: 8, right: 12, left: 16, bottom: 0 }}
            >
              <defs>
                <linearGradient id="spendAreaGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#10b981" stopOpacity={0.28} />
                  <stop offset="100%" stopColor="#10b981" stopOpacity={0} />
                </linearGradient>
                <linearGradient id="tokensAreaGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#78716c" stopOpacity={0.22} />
                  <stop offset="100%" stopColor="#78716c" stopOpacity={0} />
                </linearGradient>
              </defs>
              <CartesianGrid
                strokeDasharray="3 3"
                vertical={false}
                stroke="currentColor"
                strokeOpacity={0.1}
              />
              <XAxis
                dataKey="label"
                tickLine={false}
                axisLine={false}
                minTickGap={24}
                tick={{
                  fontSize: 11,
                  fill: "currentColor",
                  opacity: 0.55,
                  fontFamily: "var(--font-mono, monospace)",
                }}
              />
              <YAxis
                tickLine={false}
                axisLine={false}
                width={96}
                tickFormatter={(v: number) =>
                  metric === "spend" ? formatUsd(v) : formatFullTokens(v)
                }
                tick={{
                  fontSize: 11,
                  fill: "currentColor",
                  opacity: 0.55,
                  fontFamily: "var(--font-mono, monospace)",
                }}
              />
              <Tooltip
                cursor={{
                  fill: "currentColor",
                  fillOpacity: 0.05,
                  stroke: "currentColor",
                  strokeOpacity: 0.18,
                  strokeDasharray: "3 3",
                }}
                content={<TelemetryTooltip />}
              />

              {metric === "tokens" ? (
                <>
                  <Bar
                    dataKey="cachedTokens"
                    stackId="tok"
                    fill="#10b981"
                    fillOpacity={0.8}
                    radius={[0, 0, 0, 0]}
                    maxBarSize={32}
                  />
                  <Bar
                    dataKey="uncachedTokens"
                    stackId="tok"
                    fill="#78716c"
                    fillOpacity={0.35}
                    radius={[4, 4, 0, 0]}
                    maxBarSize={32}
                  />
                </>
              ) : metric === "runs" ? (
                <>
                  <Bar
                    dataKey="succeeded"
                    stackId="run"
                    fill="#78716c"
                    fillOpacity={0.65}
                    radius={[0, 0, 0, 0]}
                    maxBarSize={32}
                  />
                  <Bar
                    dataKey="failures"
                    stackId="run"
                    fill="#ef4444"
                    fillOpacity={0.9}
                    radius={[4, 4, 0, 0]}
                    maxBarSize={32}
                  />
                </>
              ) : (
                <Area
                  type="monotone"
                  dataKey="spendUsd"
                  stroke="#10b981"
                  strokeWidth={2}
                  fill="url(#spendAreaGrad)"
                  activeDot={{ r: 4, strokeWidth: 2 }}
                />
              )}
            </ComposedChart>
          </ResponsiveContainer>
        </div>

        <div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
          {metric === "tokens" && (
            <>
              <span className="flex items-center gap-1.5">
                <span className="size-2.5 rounded-xs bg-emerald-500/80" />
                Cached prompt tokens
              </span>
              <span className="flex items-center gap-1.5">
                <span className="size-2.5 rounded-xs bg-stone-500/35" />
                Uncached + output tokens
              </span>
            </>
          )}
          {metric === "runs" && (
            <>
              <span className="flex items-center gap-1.5">
                <span className="size-2.5 rounded-xs bg-stone-500/65" />
                Completed turns
              </span>
              <span className="flex items-center gap-1.5">
                <span className="size-2.5 rounded-xs bg-destructive" />
                Failed turns
              </span>
            </>
          )}
          {metric === "spend" && (
            <span className="flex items-center gap-1.5">
              <span className="size-2.5 rounded-xs bg-emerald-500" />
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
