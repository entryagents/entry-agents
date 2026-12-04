"use client";

import { useEffect, useState } from "react";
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
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  GitBranch,
  Layers,
  Wrench,
} from "lucide-react";
import type {
  AdminDeepAnalytics,
  DailyErrorPoint,
  ErrorCategoryRow,
  FunnelStage,
  HourlyActivityPoint,
  StepDepthBucket,
  ToolUsageRow,
} from "@/lib/db/admin-deep-analytics";

function formatCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function formatRelativeTime(iso: string): string {
  const diffSec = Math.max(
    0,
    Math.round((Date.now() - new Date(iso).getTime()) / 1000),
  );
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function useDeepAnalytics(windowRange: string) {
  const [data, setData] = useState<AdminDeepAnalytics | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetch(
      `/api/admin/deep-analytics?window=${encodeURIComponent(windowRange)}`,
      {
        cache: "no-store",
      },
    )
      .then((res) => (res.ok ? res.json() : null))
      .then((json: AdminDeepAnalytics | null) => {
        if (!cancelled && json) setData(json);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [windowRange]);

  return { data, loading };
}

function ToolTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: ToolUsageRow }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="min-w-[180px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-2 font-mono font-medium text-foreground">
        {row.toolName}
      </p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Calls</span>
          <span className="font-medium text-foreground">
            {formatCount(row.calls)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Errors</span>
          <span
            className={
              row.errors > 0 ? "text-destructive" : "text-muted-foreground"
            }
          >
            {formatCount(row.errors)} ({row.errorRatePct.toFixed(1)}%)
          </span>
        </div>
      </div>
    </div>
  );
}

function FunnelTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: FunnelStage }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="min-w-[180px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-1.5 font-medium text-foreground">{row.stage}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Users</span>
          <span className="font-medium text-foreground">
            {formatCount(row.users)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Of signups</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {row.conversionPct.toFixed(1)}%
          </span>
        </div>
      </div>
    </div>
  );
}

function HourlyTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: HourlyActivityPoint }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="min-w-[164px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-1.5 font-mono font-medium text-foreground">
        {row.label} UTC
      </p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Messages</span>
          <span className="font-medium text-foreground">
            {formatCount(row.messages)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Runs</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {formatCount(row.runs)}
          </span>
        </div>
      </div>
    </div>
  );
}

function StepDepthTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: StepDepthBucket }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="min-w-[152px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-1 font-medium text-foreground">{row.bucket}</p>
      <p className="font-mono tabular-nums text-muted-foreground">
        {formatCount(row.runs)} runs
      </p>
    </div>
  );
}

export function AdminToolsAndFunnelPanel({
  windowRange = "30d",
}: {
  windowRange?: string;
} = {}) {
  const { data, loading } = useDeepAnalytics(windowRange);

  if (loading && !data) {
    return (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, idx) => (
          <div
            key={idx}
            className="h-24 rounded-xl border border-border bg-card p-4"
          >
            <div className="h-3 w-24 rounded bg-muted/60" />
            <div className="mt-3 h-6 w-20 rounded bg-muted/70" />
          </div>
        ))}
      </div>
    );
  }

  if (!data) {
    return (
      <div className="rounded-xl border border-border bg-card p-6 text-center text-xs text-muted-foreground">
        Unable to load tool analytics and engagement funnel
      </div>
    );
  }

  const { tools, engagement } = data;
  const topTools = tools.topTools.slice(0, 12);

  return (
    <div className="space-y-4">
      {/* KPI strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Tool invocations (sampled)
            </span>
            <Wrench
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tracking-tight tabular-nums text-foreground">
            {formatCount(tools.totalToolCallsSampled)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCount(tools.topTools.length)} distinct tools ({windowRange})
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Tool error rate
            </span>
            <AlertTriangle
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tracking-tight tabular-nums text-foreground">
            {tools.toolErrorRatePct.toFixed(1)}%
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCount(tools.totalToolErrorsSampled)} failed calls
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Avg steps per run
            </span>
            <Layers
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tracking-tight tabular-nums text-foreground">
            {tools.avgStepsPerRun.toFixed(1)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            Max {formatCount(tools.maxStepsObserved)} steps observed
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Paid conversion
            </span>
            <GitBranch
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tracking-tight tabular-nums text-foreground">
            {(
              engagement.funnel.find((s) => s.stage === "Paid plan")
                ?.conversionPct ?? 0
            ).toFixed(1)}
            %
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCount(
              engagement.funnel.find((s) => s.stage === "Paid plan")?.users ??
                0,
            )}{" "}
            of{" "}
            {formatCount(
              engagement.funnel.find((s) => s.stage === "Signed up")?.users ??
                0,
            )}{" "}
            users
          </p>
        </div>
      </div>

      {/* Top Tools + Activation Funnel */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="border-b border-border px-4 py-3">
            <h3 className="text-sm font-medium text-foreground">
              Top agent tools ({windowRange})
            </h3>
            <p className="text-xs text-muted-foreground">
              Most frequently invoked tools across recent assistant turns
            </p>
          </div>
          <div className="p-4">
            {topTools.length === 0 ? (
              <div className="flex h-56 items-center justify-center text-xs text-muted-foreground">
                No tool invocations sampled yet
              </div>
            ) : (
              <div
                style={{ height: Math.max(220, topTools.length * 28 + 20) }}
                className="w-full"
              >
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={topTools}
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
                      tickFormatter={(v: number) => formatCount(v)}
                    />
                    <YAxis
                      type="category"
                      dataKey="toolName"
                      width={136}
                      tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <Tooltip
                      cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                      content={<ToolTooltip />}
                    />
                    <Bar dataKey="calls" radius={[0, 4, 4, 0]} maxBarSize={18}>
                      {topTools.map((t) => (
                        <Cell
                          key={t.toolName}
                          fill={
                            t.errorRatePct >= 15
                              ? "#ef4444"
                              : t.errorRatePct >= 5
                                ? "#f59e0b"
                                : "#78716c"
                          }
                        />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="border-b border-border px-4 py-3">
            <h3 className="text-sm font-medium text-foreground">
              User activation funnel
            </h3>
            <p className="text-xs text-muted-foreground">
              All-time conversion from signup through workspace, chat, and paid
              plan
            </p>
          </div>
          <div className="p-4">
            <div className="h-60 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={engagement.funnel}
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
                    tickFormatter={(v: number) => formatCount(v)}
                  />
                  <YAxis
                    type="category"
                    dataKey="stage"
                    width={126}
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                    content={<FunnelTooltip />}
                  />
                  <Bar
                    dataKey="users"
                    fill="#10b981"
                    radius={[0, 4, 4, 0]}
                    maxBarSize={20}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>
      </div>

      {/* Step Depth + Hourly Activity */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="border-b border-border px-4 py-3">
            <h3 className="text-sm font-medium text-foreground">
              Agent step depth distribution ({windowRange})
            </h3>
            <p className="text-xs text-muted-foreground">
              How many reasoning/tool steps each workflow run takes
            </p>
          </div>
          <div className="p-4">
            <div className="h-52 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={tools.stepDepth}
                  margin={{ top: 8, right: 12, left: 4, bottom: 0 }}
                >
                  <CartesianGrid
                    stroke="var(--border)"
                    strokeDasharray="3 3"
                    strokeOpacity={0.55}
                    vertical={false}
                  />
                  <XAxis
                    dataKey="bucket"
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <YAxis
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    width={56}
                    tickFormatter={(v: number) => formatCount(v)}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                    content={<StepDepthTooltip />}
                  />
                  <Bar
                    dataKey="runs"
                    fill="#78716c"
                    radius={[4, 4, 0, 0]}
                    maxBarSize={36}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
            {tools.finishReasons.length > 0 && (
              <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/70 pt-3 font-mono text-xs tabular-nums text-muted-foreground">
                {tools.finishReasons.slice(0, 6).map((fr) => (
                  <span
                    key={fr.reason}
                    className="rounded border border-border/80 bg-muted/30 px-2 py-0.5"
                  >
                    {fr.reason}: {formatCount(fr.count)}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <div>
              <h3 className="text-sm font-medium text-foreground">
                Hourly platform activity (UTC, {windowRange})
              </h3>
              <p className="text-xs text-muted-foreground">
                Peak usage hours across user prompts and workflow runs
              </p>
            </div>
            <Clock className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <div className="p-4">
            <div className="h-56 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={engagement.hourlyUtc30d}
                  margin={{ top: 8, right: 8, left: 4, bottom: 0 }}
                >
                  <CartesianGrid
                    stroke="var(--border)"
                    strokeDasharray="3 3"
                    strokeOpacity={0.55}
                    vertical={false}
                  />
                  <XAxis
                    dataKey="label"
                    tick={{ fill: "var(--muted-foreground)", fontSize: 10 }}
                    axisLine={false}
                    tickLine={false}
                    interval={2}
                  />
                  <YAxis
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    width={52}
                    tickFormatter={(v: number) => formatCount(v)}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                    content={<HourlyTooltip />}
                  />
                  <Bar
                    dataKey="messages"
                    fill="#78716c"
                    radius={[3, 3, 0, 0]}
                    maxBarSize={14}
                  />
                  <Bar
                    dataKey="runs"
                    fill="#10b981"
                    radius={[3, 3, 0, 0]}
                    maxBarSize={14}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function ErrorTrendTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: DailyErrorPoint }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="min-w-[172px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-2 font-mono font-medium text-foreground">{row.date}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Completed</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {formatCount(row.completed)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Failed</span>
          <span className="text-destructive">{formatCount(row.failed)}</span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Aborted</span>
          <span className="text-amber-600 dark:text-amber-400">
            {formatCount(row.aborted)}
          </span>
        </div>
      </div>
    </div>
  );
}

function ErrorCategoryTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: ErrorCategoryRow }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="min-w-[168px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-1.5 font-medium text-foreground">{row.category}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Failures</span>
          <span className="font-medium text-destructive">
            {formatCount(row.count)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Share</span>
          <span className="text-muted-foreground">
            {row.sharePct.toFixed(1)}%
          </span>
        </div>
      </div>
    </div>
  );
}

export function AdminErrorTaxonomyPanel({
  windowRange = "30d",
}: {
  windowRange?: string;
} = {}) {
  const { data, loading } = useDeepAnalytics(windowRange);

  if (loading && !data) {
    return <div className="h-48 rounded-xl border border-border bg-card p-4" />;
  }

  if (!data) {
    return (
      <div className="rounded-xl border border-border bg-card p-6 text-center text-xs text-muted-foreground">
        Unable to load error taxonomy
      </div>
    );
  }

  const { errors } = data;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Failed runs ({windowRange})
            </span>
            <AlertTriangle
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tracking-tight tabular-nums text-foreground">
            {formatCount(errors.totalFailed30d)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {errors.failureRatePct.toFixed(1)}% failure rate
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Completed runs ({windowRange})
            </span>
            <CheckCircle2
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tracking-tight tabular-nums text-foreground">
            {formatCount(errors.totalCompleted30d)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCount(errors.totalAborted30d)} aborted by user
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4 sm:col-span-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Top failure category
            </span>
          </div>
          <p className="mt-2 text-xl font-medium tracking-tight text-foreground">
            {errors.categories[0]?.category ?? "No failures"}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {errors.categories[0]
              ? `${formatCount(errors.categories[0].count)} runs (${errors.categories[0].sharePct.toFixed(1)}% of failures)`
              : "Zero failed workflow runs in {windowRange}"}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="border-b border-border px-4 py-3">
            <h3 className="text-sm font-medium text-foreground">
              Daily run outcomes ({windowRange})
            </h3>
            <p className="text-xs text-muted-foreground">
              Completed, aborted, and failed workflow runs
            </p>
          </div>
          <div className="p-4">
            <div className="h-56 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart
                  data={errors.dailyTrend14d}
                  margin={{ top: 8, right: 12, left: 4, bottom: 0 }}
                >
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
                  />
                  <YAxis
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    width={52}
                    tickFormatter={(v: number) => formatCount(v)}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                    content={<ErrorTrendTooltip />}
                  />
                  <Bar
                    dataKey="completed"
                    stackId="runs"
                    fill="#10b981"
                    fillOpacity={0.75}
                    maxBarSize={24}
                  />
                  <Bar
                    dataKey="aborted"
                    stackId="runs"
                    fill="#f59e0b"
                    maxBarSize={24}
                  />
                  <Area
                    type="monotone"
                    dataKey="failed"
                    stroke="#ef4444"
                    strokeWidth={2}
                    fill="#ef4444"
                    fillOpacity={0.14}
                  />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="border-b border-border px-4 py-3">
            <h3 className="text-sm font-medium text-foreground">
              Error categories ({windowRange})
            </h3>
            <p className="text-xs text-muted-foreground">
              Automatic root-cause classification of failed runs
            </p>
          </div>
          <div className="p-4">
            {errors.categories.length === 0 ? (
              <div className="flex h-56 items-center justify-center text-xs text-muted-foreground">
                No failures recorded in {windowRange}
              </div>
            ) : (
              <div className="h-56 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={errors.categories}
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
                      tickFormatter={(v: number) => formatCount(v)}
                    />
                    <YAxis
                      type="category"
                      dataKey="category"
                      width={126}
                      tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <Tooltip
                      cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                      content={<ErrorCategoryTooltip />}
                    />
                    <Bar
                      dataKey="count"
                      fill="#ef4444"
                      radius={[0, 4, 4, 0]}
                      maxBarSize={20}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Top error signatures table */}
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div>
            <h3 className="text-sm font-medium text-foreground">
              Top error signatures ({windowRange})
            </h3>
            <p className="text-xs text-muted-foreground">
              Deduplicated failure messages grouped by root cause
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="font-mono text-xs tabular-nums text-muted-foreground">
              {formatCount(errors.topSignatures.length)} signatures
            </span>
            {errors.topSignatures.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  const header =
                    "category,signature,runs,affected_users,top_model,last_seen_at";
                  const rows = errors.topSignatures.map((s) =>
                    [
                      JSON.stringify(s.category),
                      JSON.stringify(s.signature),
                      s.count,
                      s.affectedUsers,
                      JSON.stringify(s.topModel),
                      s.lastSeenAt,
                    ].join(","),
                  );
                  const blob = new Blob([[header, ...rows].join("\n")], {
                    type: "text/csv;charset=utf-8",
                  });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = `error-signatures-${windowRange}-${new Date().toISOString().slice(0, 10)}.csv`;
                  a.click();
                  URL.revokeObjectURL(url);
                }}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted"
              >
                <Download className="size-3" strokeWidth={1.5} />
                CSV
              </button>
            ) : null}
          </div>
        </div>

        <div className="overflow-x-auto">
          {errors.topSignatures.length === 0 ? (
            <div className="p-6 text-center text-xs text-muted-foreground">
              No error signatures recorded
            </div>
          ) : (
            <table className="w-full text-left text-xs">
              <thead className="border-b border-border bg-muted/30 text-muted-foreground">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Category</th>
                  <th className="px-4 py-2.5 font-medium">Error message</th>
                  <th className="px-4 py-2.5 text-right font-medium">Runs</th>
                  <th className="px-4 py-2.5 text-right font-medium">Users</th>
                  <th className="px-4 py-2.5 font-medium">Top model</th>
                  <th className="px-4 py-2.5 text-right font-medium">
                    Last seen
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/70">
                {errors.topSignatures.map((sig, idx) => (
                  <tr
                    key={`${sig.category}-${idx}`}
                    className="transition-colors duration-150 hover:bg-muted/20"
                  >
                    <td className="whitespace-nowrap px-4 py-2.5">
                      <span className="rounded border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium text-foreground">
                        {sig.category}
                      </span>
                    </td>
                    <td className="max-w-md truncate px-4 py-2.5 font-mono text-xs text-foreground">
                      <span title={sig.signature}>{sig.signature}</span>
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-destructive">
                      {formatCount(sig.count)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-foreground">
                      {formatCount(sig.affectedUsers)}
                    </td>
                    <td className="max-w-[160px] truncate px-4 py-2.5 font-mono text-xs text-muted-foreground">
                      {sig.topModel}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                      {formatRelativeTime(sig.lastSeenAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
