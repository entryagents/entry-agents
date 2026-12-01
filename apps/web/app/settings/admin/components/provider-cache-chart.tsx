"use client";

import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Zap } from "lucide-react";
import type { TelemetryProviderCacheRow } from "@/lib/db/admin-telemetry";
import { formatUsd } from "./telemetry-charts";

function formatCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function ProviderTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: TelemetryProviderCacheRow }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  return (
    <div className="min-w-[216px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="font-medium text-foreground">{row.label}</p>
      <p className="mb-2 text-[11px] text-muted-foreground">{row.strategy}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Cache hit</span>
          <span className="font-medium text-emerald-600 dark:text-emerald-400">
            {row.hitPct.toFixed(1)}%
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Total spend</span>
          <span className="text-foreground">{formatUsd(row.spendUsd)}</span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Est. saved</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {formatUsd(row.estimatedSavingsUsd)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Cached tokens</span>
          <span className="text-muted-foreground">
            {formatCount(row.cachedInputTokens)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Turns</span>
          <span className="text-muted-foreground">
            {formatCount(row.events)}
          </span>
        </div>
      </div>
    </div>
  );
}

export function ProviderCacheChart({
  providers,
  overallHitPct,
  estimatedSavingsUsd,
  windowLabel,
}: {
  providers: TelemetryProviderCacheRow[];
  overallHitPct: number;
  estimatedSavingsUsd: number;
  windowLabel: string;
}) {
  if (providers.length === 0) return null;

  const sortedBySpend = [...providers]
    .sort((a, b) => b.spendUsd - a.spendUsd)
    .slice(0, 8);

  const chartHeight = Math.max(180, sortedBySpend.length * 32 + 24);

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {/* Cache hit % by provider */}
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <Zap className="size-4 text-muted-foreground" strokeWidth={1.5} />
            <div>
              <h3 className="text-sm font-medium text-foreground">
                Prompt cache hit rate by provider ({windowLabel})
              </h3>
              <p className="text-xs text-muted-foreground">
                Percentage of input tokens served from KV prefix cache
              </p>
            </div>
          </div>
          <span className="font-mono text-xs tabular-nums text-emerald-600 dark:text-emerald-400">
            {overallHitPct.toFixed(1)}% overall
          </span>
        </div>

        <div className="p-4">
          <div style={{ height: chartHeight }} className="w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={sortedBySpend}
                layout="vertical"
                margin={{ top: 4, right: 16, left: 4, bottom: 0 }}
              >
                <CartesianGrid
                  stroke="var(--border)"
                  strokeDasharray="3 3"
                  strokeOpacity={0.55}
                  horizontal={false}
                />
                <XAxis
                  type="number"
                  domain={[0, 100]}
                  tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                  axisLine={false}
                  tickLine={false}
                  tickFormatter={(v: number) => `${v}%`}
                />
                <YAxis
                  type="category"
                  dataKey="label"
                  width={116}
                  tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip
                  cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                  content={<ProviderTooltip />}
                />
                <Bar
                  dataKey="hitPct"
                  fill="#10b981"
                  radius={[0, 4, 4, 0]}
                  maxBarSize={18}
                />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      {/* Provider spend vs estimated cache savings */}
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div>
            <h3 className="text-sm font-medium text-foreground">
              Provider spend vs cache savings ({windowLabel})
            </h3>
            <p className="text-xs text-muted-foreground">
              Actual provider cost compared against estimated prompt cache
              savings
            </p>
          </div>
          <span className="font-mono text-xs tabular-nums text-emerald-600 dark:text-emerald-400">
            {formatUsd(estimatedSavingsUsd)} saved
          </span>
        </div>

        <div className="p-4">
          <div style={{ height: chartHeight }} className="w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={sortedBySpend}
                layout="vertical"
                margin={{ top: 4, right: 16, left: 4, bottom: 0 }}
              >
                <CartesianGrid
                  stroke="var(--border)"
                  strokeDasharray="3 3"
                  strokeOpacity={0.55}
                  horizontal={false}
                />
                <XAxis
                  type="number"
                  tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                  axisLine={false}
                  tickLine={false}
                  tickFormatter={(v: number) => formatUsd(v)}
                />
                <YAxis
                  type="category"
                  dataKey="label"
                  width={116}
                  tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip
                  cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                  content={<ProviderTooltip />}
                />
                <Bar
                  dataKey="spendUsd"
                  fill="#78716c"
                  radius={[0, 4, 4, 0]}
                  maxBarSize={12}
                />
                <Bar
                  dataKey="estimatedSavingsUsd"
                  fill="#10b981"
                  radius={[0, 4, 4, 0]}
                  maxBarSize={12}
                />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>
    </div>
  );
}
