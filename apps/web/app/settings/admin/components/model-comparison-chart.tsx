"use client";

import { useMemo, useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { AdminTelemetryPayload } from "@/lib/db/admin-telemetry";
import { formatDurationMs, formatUsd } from "./telemetry-charts";

type ModelChartMetric = "spend" | "tokens" | "cache" | "latency" | "errors";

interface ModelChartRow {
  modelId: string;
  shortName: string;
  spendUsd: number;
  totalTokens: number;
  cacheHitPct: number;
  avgDurationMs: number;
  errorRatePct: number;
  runs: number;
}

function ModelChartTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: ModelChartRow }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  return (
    <div className="min-w-[200px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-2 font-mono font-medium text-foreground">
        {row.modelId}
      </p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Spend</span>
          <span className="font-medium text-foreground">
            {formatUsd(row.spendUsd)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Tokens</span>
          <span className="text-foreground">
            {Math.round(row.totalTokens).toLocaleString("en-US")}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Cache hit</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {row.cacheHitPct.toFixed(1)}%
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Avg latency</span>
          <span className="text-muted-foreground">
            {formatDurationMs(row.avgDurationMs)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Error rate</span>
          <span
            className={
              row.errorRatePct >= 5
                ? "text-destructive"
                : "text-muted-foreground"
            }
          >
            {row.errorRatePct.toFixed(1)}%
          </span>
        </div>
      </div>
    </div>
  );
}

export function ModelComparisonChart({
  perModel,
}: {
  perModel: AdminTelemetryPayload["perModel"];
}) {
  const [metric, setMetric] = useState<ModelChartMetric>("spend");

  const chartData = useMemo<ModelChartRow[]>(() => {
    const mapped = perModel.map((m) => ({
      modelId: m.modelId,
      shortName:
        m.modelId.length > 26 ? `${m.modelId.slice(0, 24)}…` : m.modelId,
      spendUsd: m.spendUsd,
      totalTokens: m.inputTokens + m.outputTokens,
      cacheHitPct: m.cacheHitPct,
      avgDurationMs: m.avgDurationMs,
      errorRatePct: m.errorRatePct,
      runs: m.runs || m.usageEvents,
    }));

    const key = (r: ModelChartRow) => {
      switch (metric) {
        case "spend":
          return r.spendUsd;
        case "tokens":
          return r.totalTokens;
        case "cache":
          return r.cacheHitPct;
        case "latency":
          return r.avgDurationMs;
        case "errors":
          return r.errorRatePct;
      }
    };

    return mapped.sort((a, b) => key(b) - key(a)).slice(0, 8);
  }, [perModel, metric]);

  if (chartData.length === 0) return null;

  const dataKey: keyof ModelChartRow =
    metric === "spend"
      ? "spendUsd"
      : metric === "tokens"
        ? "totalTokens"
        : metric === "cache"
          ? "cacheHitPct"
          : metric === "latency"
            ? "avgDurationMs"
            : "errorRatePct";

  const barColor =
    metric === "cache" || metric === "spend"
      ? "#10b981"
      : metric === "errors"
        ? "#ef4444"
        : "#78716c";

  const formatTick = (v: number) => {
    if (metric === "spend") return formatUsd(v);
    if (metric === "cache" || metric === "errors") return `${Math.round(v)}%`;
    if (metric === "latency") return formatDurationMs(v);
    return Math.round(v).toLocaleString("en-US");
  };

  return (
    <div className="mb-4 space-y-3 rounded-lg border border-border/70 bg-muted/15 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          Top models comparison
        </span>
        <div className="flex flex-wrap items-center gap-0.5 rounded-lg border border-border/80 bg-background/60 p-0.5 text-xs">
          {(
            [
              { id: "spend", label: "Spend" },
              { id: "tokens", label: "Tokens" },
              { id: "cache", label: "Cache %" },
              { id: "latency", label: "Latency" },
              { id: "errors", label: "Errors %" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setMetric(tab.id)}
              className={`rounded-md px-2 py-1 font-medium transition-colors duration-150 ${
                metric === tab.id
                  ? "bg-muted text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      <div style={{ height: Math.max(150, chartData.length * 32 + 24) }}>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart
            data={chartData}
            layout="vertical"
            margin={{ top: 4, right: 16, left: 8, bottom: 0 }}
          >
            <CartesianGrid
              strokeDasharray="3 3"
              horizontal={false}
              stroke="currentColor"
              strokeOpacity={0.1}
            />
            <XAxis
              type="number"
              tickLine={false}
              axisLine={false}
              tickFormatter={formatTick}
              tick={{
                fontSize: 11,
                fill: "currentColor",
                opacity: 0.55,
                fontFamily: "var(--font-mono, monospace)",
              }}
            />
            <YAxis
              type="category"
              dataKey="shortName"
              tickLine={false}
              axisLine={false}
              width={165}
              tick={{
                fontSize: 11,
                fill: "currentColor",
                opacity: 0.8,
                fontFamily: "var(--font-mono, monospace)",
              }}
            />
            <Tooltip
              cursor={{ fill: "currentColor", fillOpacity: 0.05 }}
              content={<ModelChartTooltip />}
            />
            <Bar
              dataKey={dataKey}
              fill={barColor}
              fillOpacity={0.82}
              radius={[0, 4, 4, 0]}
              barSize={16}
            />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
