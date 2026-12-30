"use client";

import { useMemo, useState } from "react";
import {
  Area,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ComposedChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Clock, Database, Radio, TrendingUp } from "lucide-react";
import type {
  CacheModelRow,
  DailyMetricsRow,
  GatewayEstimatePresentation,
  LatencyStats,
} from "./gateway-dashboard-types";
import {
  formatLatency,
  formatMoney,
  formatNumber,
  presentGatewayEstimate,
} from "./gateway-dashboard-types";

type DailyChartMode = "requests" | "spend";

interface DailyPoint {
  day: string;
  label: string;
  requests: number;
  requests2xx: number;
  requests4xx: number;
  requests5xx: number;
  upstreamErrors: number;
  estimatedSpend: number | null;
  estimate: GatewayEstimatePresentation;
}

/** Compact amount with coverage in the existing cell/tooltip, not a new column. */
export function GatewayEstimateAmount({
  estimate,
}: {
  estimate: GatewayEstimatePresentation;
}) {
  return (
    <span
      className="inline-flex flex-col items-end leading-tight"
      title={estimate.detail}
      aria-label={`${estimate.value}. ${estimate.detail}`}
    >
      <span>{estimate.value}</span>
      {estimate.status !== "complete" && estimate.status !== "empty" && (
        <span className="font-sans text-[10px] font-normal text-muted-foreground">
          {estimate.label}
        </span>
      )}
    </span>
  );
}

function DailyTrafficTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: DailyPoint }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  return (
    <div className="min-w-[200px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-2 font-mono font-medium text-foreground">{row.day}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Requests</span>
          <span className="font-medium text-foreground">
            {formatNumber(row.requests)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">2xx</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {formatNumber(row.requests2xx)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">4xx</span>
          <span className="text-amber-600 dark:text-amber-400">
            {formatNumber(row.requests4xx)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">5xx</span>
          <span className="text-destructive">
            {formatNumber(row.requests5xx)}
          </span>
        </div>
        <div className="my-1.5 border-t border-border/60" />
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Est. spend</span>
          <span className="font-medium text-foreground">
            <GatewayEstimateAmount estimate={row.estimate} />
          </span>
        </div>
      </div>
    </div>
  );
}

export function GatewayDailyTrafficChart({
  dailyRows,
}: {
  dailyRows: DailyMetricsRow[];
}) {
  const [mode, setMode] = useState<DailyChartMode>("requests");

  const chartData = useMemo<DailyPoint[]>(() => {
    return [...dailyRows].toReversed().map((row) => {
      const estimate = presentGatewayEstimate(row);
      return {
        day: row.day,
        label: row.day.slice(5),
        requests: row.requests || 0,
        requests2xx: row.requests2xx || 0,
        requests4xx: row.requests4xx || 0,
        requests5xx: row.requests5xx || 0,
        upstreamErrors: row.upstreamErrors || 0,
        estimatedSpend: estimate.amount,
        estimate,
      };
    });
  }, [dailyRows]);

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <TrendingUp
            className="size-4 text-muted-foreground"
            strokeWidth={1.5}
          />
          <div>
            <h3 className="text-sm font-medium text-foreground">
              Daily traffic and spend
            </h3>
            <p className="text-xs text-muted-foreground">
              Last {chartData.length} days (WAT rollover)
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 rounded-lg border border-border/80 bg-muted/20 p-0.5 text-xs">
          {(
            [
              { id: "requests", label: "Requests by status" },
              { id: "spend", label: "Daily estimate" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setMode(tab.id)}
              className={`rounded-md px-2.5 py-1 font-medium transition-colors duration-150 ${
                mode === tab.id
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      <div className="p-4">
        {chartData.length === 0 ? (
          <div className="flex h-56 items-center justify-center text-xs text-muted-foreground">
            No daily traffic recorded yet
          </div>
        ) : (
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart
                data={chartData}
                margin={{ top: 8, right: 12, left: 8, bottom: 0 }}
              >
                <defs>
                  <linearGradient
                    id="gatewaySpendFill"
                    x1="0"
                    y1="0"
                    x2="0"
                    y2="1"
                  >
                    <stop offset="5%" stopColor="#10b981" stopOpacity={0.28} />
                    <stop offset="95%" stopColor="#10b981" stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid
                  stroke="var(--border)"
                  strokeDasharray="3 3"
                  strokeOpacity={0.55}
                  vertical={false}
                />
                <XAxis
                  dataKey="label"
                  tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                  axisLine={false}
                  tickLine={false}
                  dy={6}
                />
                <YAxis
                  tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                  axisLine={false}
                  tickLine={false}
                  width={mode === "spend" ? 64 : 76}
                  tickFormatter={(v: number) =>
                    mode === "spend" ? formatMoney(v) : formatNumber(v)
                  }
                />
                <Tooltip
                  cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                  content={<DailyTrafficTooltip />}
                />
                {mode === "requests" ? (
                  <>
                    <Bar
                      dataKey="requests2xx"
                      stackId="status"
                      fill="#10b981"
                      radius={[0, 0, 0, 0]}
                      maxBarSize={32}
                    />
                    <Bar
                      dataKey="requests4xx"
                      stackId="status"
                      fill="#f59e0b"
                      radius={[0, 0, 0, 0]}
                      maxBarSize={32}
                    />
                    <Bar
                      dataKey="requests5xx"
                      stackId="status"
                      fill="#ef4444"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={32}
                    />
                  </>
                ) : (
                  <Area
                    type="monotone"
                    dataKey="estimatedSpend"
                    connectNulls={false}
                    stroke="#10b981"
                    strokeWidth={2}
                    fill="url(#gatewaySpendFill)"
                    activeDot={{ r: 4, strokeWidth: 0 }}
                  />
                )}
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>
    </div>
  );
}

interface LatencyPoint {
  metric: string;
  latencyMs: number;
  ttftMs: number;
}

function LatencyTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: LatencyPoint }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  return (
    <div className="min-w-[172px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-2 font-mono font-medium text-foreground">{row.metric}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Total latency</span>
          <span className="font-medium text-foreground">
            {formatLatency(row.latencyMs)}
          </span>
        </div>
        {row.ttftMs > 0 ? (
          <div className="flex items-center justify-between gap-4">
            <span className="font-sans text-muted-foreground">TTFT</span>
            <span className="text-emerald-600 dark:text-emerald-400">
              {formatLatency(row.ttftMs)}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function GatewayLatencyChart({
  latency,
  ttft,
}: {
  latency?: LatencyStats;
  ttft?: LatencyStats;
}) {
  const data = useMemo<LatencyPoint[]>(() => {
    if (!latency || latency.count === 0) return [];
    return [
      {
        metric: "avg",
        latencyMs: latency.avg ?? latency.p50,
        ttftMs: ttft?.count ? (ttft.avg ?? ttft.p50) : 0,
      },
      {
        metric: "p50",
        latencyMs: latency.p50,
        ttftMs: ttft?.count ? ttft.p50 : 0,
      },
      {
        metric: "p95",
        latencyMs: latency.p95,
        ttftMs: ttft?.count ? ttft.p95 : 0,
      },
      {
        metric: "p99",
        latencyMs: latency.p99,
        ttftMs: ttft?.count ? ttft.p99 : 0,
      },
    ];
  }, [latency, ttft]);

  const hasTtft = Boolean(ttft && ttft.count > 0);

  return (
    <div className="flex flex-col overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <Clock className="size-4 text-muted-foreground" strokeWidth={1.5} />
          <h3 className="text-sm font-medium text-foreground">
            Latency distribution
          </h3>
        </div>
        {latency && latency.count > 0 ? (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {formatNumber(latency.count)} samples
          </span>
        ) : null}
      </div>

      <div className="flex-1 p-4">
        {data.length === 0 ? (
          <div className="flex h-48 items-center justify-center text-xs text-muted-foreground">
            No latency records yet
          </div>
        ) : (
          <>
            <div className="h-52 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={data}
                  margin={{ top: 8, right: 12, left: 4, bottom: 0 }}
                >
                  <CartesianGrid
                    stroke="var(--border)"
                    strokeDasharray="3 3"
                    strokeOpacity={0.55}
                    vertical={false}
                  />
                  <XAxis
                    dataKey="metric"
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <YAxis
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    width={58}
                    tickFormatter={(v: number) => formatLatency(v)}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                    content={<LatencyTooltip />}
                  />
                  <Bar
                    dataKey="latencyMs"
                    name="Latency"
                    fill="#78716c"
                    radius={[4, 4, 0, 0]}
                    maxBarSize={32}
                  />
                  {hasTtft ? (
                    <Bar
                      dataKey="ttftMs"
                      name="TTFT"
                      fill="#10b981"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={32}
                    />
                  ) : null}
                </BarChart>
              </ResponsiveContainer>
            </div>

            {latency ? (
              <div className="mt-3 flex flex-wrap items-center gap-4 border-t border-border/70 pt-3 font-mono text-xs tabular-nums text-muted-foreground">
                <span>Min {formatLatency(latency.min || 0)}</span>
                <span>Max {formatLatency(latency.max || 0)}</span>
                {hasTtft ? (
                  <span className="text-emerald-600 dark:text-emerald-400">
                    TTFT p50 {formatLatency(ttft?.p50 ?? 0)}
                  </span>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>

      <div className="border-t border-border px-4 py-3 text-xs leading-relaxed text-muted-foreground">
        Percentiles and mean over the most recent 500 upstream attempts. TTFT
        measures time to first streamed byte.
      </div>
    </div>
  );
}

interface StatusPoint {
  code: number;
  label: string;
  count: number;
  pct: number;
  fill: string;
}

function StatusTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: StatusPoint }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  return (
    <div className="min-w-[164px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-1.5 font-mono font-medium text-foreground">
        POST {row.label}
      </p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Attempts</span>
          <span className="font-medium text-foreground">
            {formatNumber(row.count)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Share</span>
          <span className="text-muted-foreground">{row.pct.toFixed(1)}%</span>
        </div>
      </div>
    </div>
  );
}

export function GatewayStatusChart({
  statusBreakdown,
}: {
  statusBreakdown: Record<string, number>;
}) {
  const entries = useMemo<StatusPoint[]>(() => {
    const raw = Object.entries(statusBreakdown)
      .map(([code, count]) => ({ code: Number(code), count }))
      .filter((e) => e.count > 0)
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);
    const total = raw.reduce((sum, e) => sum + e.count, 0) || 1;
    return raw.map((entry) => {
      const is2xx = entry.code >= 200 && entry.code < 300;
      const is4xx = entry.code >= 400 && entry.code < 500;
      const is5xx = entry.code >= 500;
      return {
        code: entry.code,
        label: entry.code === 0 ? "0 (fail)" : String(entry.code),
        count: entry.count,
        pct: (entry.count / total) * 100,
        fill: is2xx
          ? "#10b981"
          : is4xx
            ? "#f59e0b"
            : is5xx
              ? "#ef4444"
              : "#78716c",
      };
    });
  }, [statusBreakdown]);

  return (
    <div className="flex flex-col overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <Radio className="size-4 text-muted-foreground" strokeWidth={1.5} />
          <h3 className="text-sm font-medium text-foreground">
            Request status codes
          </h3>
        </div>
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          {entries.length} code{entries.length === 1 ? "" : "s"}
        </span>
      </div>

      <div className="flex-1 p-4">
        {entries.length === 0 ? (
          <div className="flex h-48 items-center justify-center text-xs text-muted-foreground">
            No status breakdown yet
          </div>
        ) : (
          <div className="h-56 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={entries}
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
                  tickFormatter={(v: number) => formatNumber(v)}
                />
                <YAxis
                  type="category"
                  dataKey="label"
                  width={68}
                  tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip
                  cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                  content={<StatusTooltip />}
                />
                <Bar dataKey="count" radius={[0, 4, 4, 0]} maxBarSize={22}>
                  {entries.map((entry) => (
                    <Cell key={entry.code} fill={entry.fill} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>

      <div className="border-t border-border px-4 py-3 text-xs leading-relaxed text-muted-foreground">
        Counts every upstream attempt including fallback retries. Status 0
        indicates no upstream response due to timeout, disconnect, or open
        circuit.
      </div>
    </div>
  );
}

function CacheTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: CacheModelRow }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  return (
    <div className="min-w-[210px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-2 font-mono font-medium text-foreground">{row.name}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Hit rate</span>
          <span className="font-medium text-emerald-600 dark:text-emerald-400">
            {row.pct.toFixed(1)}%
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Cache read</span>
          <span className="text-foreground">{formatNumber(row.cacheRead)}</span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Prompt tokens</span>
          <span className="text-muted-foreground">
            {formatNumber(row.denom)}
          </span>
        </div>
      </div>
    </div>
  );
}

export function GatewayCacheHitChart({
  cacheRows,
  avgCachePct,
  totalCacheRead,
  totalCacheDenom,
}: {
  cacheRows: CacheModelRow[];
  avgCachePct: number;
  totalCacheRead: number;
  totalCacheDenom: number;
}) {
  const topRows = cacheRows.slice(0, 12);
  const chartHeight = Math.max(200, topRows.length * 32 + 24);

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <Database
            className="size-4 text-muted-foreground"
            strokeWidth={1.5}
          />
          <div>
            <h3 className="text-sm font-medium text-foreground">
              Cache hit rate by model
            </h3>
            <p className="text-xs text-muted-foreground">
              Share of prompt tokens served from provider cache
            </p>
          </div>
        </div>
        <span className="rounded-md border border-border px-2 py-0.5 font-mono text-xs tabular-nums text-muted-foreground">
          {avgCachePct.toFixed(1)}% weighted avg
        </span>
      </div>

      <div className="p-4">
        {topRows.length === 0 ? (
          <div className="flex h-40 items-center justify-center text-xs text-muted-foreground">
            No request traffic with cache data yet
          </div>
        ) : (
          <>
            <div style={{ height: chartHeight }} className="w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={topRows}
                  layout="vertical"
                  margin={{ top: 4, right: 20, left: 8, bottom: 0 }}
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
                    dataKey="shortName"
                    width={176}
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                    content={<CacheTooltip />}
                  />
                  <Bar dataKey="pct" radius={[0, 4, 4, 0]} maxBarSize={18}>
                    {topRows.map((row) => (
                      <Cell
                        key={row.name}
                        fill={
                          row.pct >= 60
                            ? "#10b981"
                            : row.pct >= 25
                              ? "#78716c"
                              : "#a8a29e"
                        }
                      />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3 font-mono text-xs tabular-nums text-muted-foreground">
              <span>
                {formatNumber(cacheRows.length)} model
                {cacheRows.length === 1 ? "" : "s"} with traffic
              </span>
              <span>
                {formatNumber(totalCacheRead)} / {formatNumber(totalCacheDenom)}{" "}
                prompt tokens from cache
              </span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
