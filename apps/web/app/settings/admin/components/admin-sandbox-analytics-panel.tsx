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
  Box,
  Code2,
  Download,
  GitPullRequest,
} from "lucide-react";
import type {
  AdminSandboxAnalytics,
  DailyWorkspacePoint,
  LifecycleStateCount,
} from "@/lib/db/admin-sandbox-analytics";

function formatCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function formatRelative(iso: string): string {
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

function DailyWorkspaceTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: DailyWorkspacePoint }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="min-w-[172px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-2 font-mono font-medium text-foreground">{row.date}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Workspaces</span>
          <span className="font-medium text-foreground">
            {formatCount(row.created)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">With PR</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {formatCount(row.withPr)}
          </span>
        </div>
        {row.failed > 0 ? (
          <div className="flex justify-between gap-4">
            <span className="font-sans text-muted-foreground">Failed</span>
            <span className="text-destructive">{formatCount(row.failed)}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function StateTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: LifecycleStateCount }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="rounded-lg border border-border bg-popover/95 px-3 py-2 text-xs shadow-md backdrop-blur-xs">
      <p className="font-mono font-medium text-foreground">{row.state}</p>
      <p className="mt-0.5 font-mono tabular-nums text-muted-foreground">
        {formatCount(row.count)} workspaces
      </p>
    </div>
  );
}

export function AdminSandboxAnalyticsPanel({
  windowRange = "30d",
}: {
  windowRange?: string;
}) {
  const [data, setData] = useState<AdminSandboxAnalytics | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    fetch(
      `/api/admin/sandbox-analytics?window=${encodeURIComponent(windowRange)}`,
      { cache: "no-store" },
    )
      .then((res) => (res.ok ? res.json() : null))
      .then((json: AdminSandboxAnalytics | null) => {
        if (!cancelled && json) setData(json);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [windowRange]);

  if (loading && !data) {
    return (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, idx) => (
          <div
            key={idx}
            className="h-24 rounded-xl border border-border bg-card p-4"
          >
            <div className="h-3 w-20 rounded bg-muted/60" />
            <div className="mt-3 h-6 w-16 rounded bg-muted/70" />
          </div>
        ))}
      </div>
    );
  }

  if (!data) {
    return (
      <div className="rounded-xl border border-border bg-card p-6 text-center text-xs text-muted-foreground">
        Unable to load sandbox &amp; code impact analytics
      </div>
    );
  }

  const { totals } = data;

  return (
    <div className="space-y-4">
      {/* KPI strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Workspaces provisioned
            </span>
            <Box className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(totals.totalSessions)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCount(totals.sessions30d)} in {windowRange} ·{" "}
            {formatCount(totals.distinctRepos)} repos
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Code shipped
            </span>
            <Code2 className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <p className="mt-2 font-mono text-xl font-medium tabular-nums">
            <span className="text-emerald-600 dark:text-emerald-400">
              +{formatCount(totals.totalLinesAdded)}
            </span>{" "}
            <span className="text-destructive">
              -{formatCount(totals.totalLinesRemoved)}
            </span>
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Tracked lines changed across workspaces
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Pull requests
            </span>
            <GitPullRequest
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(totals.totalPrsOpened)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCount(totals.totalPrsMerged)} merged (
            {totals.totalPrsOpened > 0
              ? `${Math.round((totals.totalPrsMerged / totals.totalPrsOpened) * 100)}%`
              : "0%"}
            )
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Sandbox failures ({windowRange})
            </span>
            <AlertTriangle
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p
            className={`mt-2 font-mono text-2xl font-medium tabular-nums ${
              totals.lifecycleFailures30d > 0
                ? "text-destructive"
                : "text-foreground"
            }`}
          >
            {formatCount(totals.lifecycleFailures30d)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Provisioning or lifecycle errors
          </p>
        </div>
      </div>

      {/* Charts */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="overflow-hidden rounded-xl border border-border bg-card lg:col-span-2">
          <div className="border-b border-border px-4 py-3">
            <h3 className="text-sm font-medium text-foreground">
              Daily workspaces created ({windowRange})
            </h3>
            <p className="text-xs text-muted-foreground">
              New sessions provisioned, PRs created, and failed sandboxes (UTC)
            </p>
          </div>
          <div className="p-4">
            <div className="h-56 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart
                  data={data.daily14d}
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
                    width={48}
                    tickFormatter={(v: number) => formatCount(v)}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                    content={<DailyWorkspaceTooltip />}
                  />
                  <Bar
                    dataKey="created"
                    fill="#78716c"
                    fillOpacity={0.65}
                    radius={[3, 3, 0, 0]}
                    maxBarSize={22}
                  />
                  <Area
                    type="monotone"
                    dataKey="withPr"
                    stroke="#10b981"
                    strokeWidth={2}
                    fill="#10b981"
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
              Lifecycle state breakdown
            </h3>
            <p className="text-xs text-muted-foreground">
              Distribution of all workspace sandbox states
            </p>
          </div>
          <div className="p-4">
            <div className="h-56 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={data.lifecycleStates}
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
                    dataKey="state"
                    width={96}
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                    content={<StateTooltip />}
                  />
                  <Bar dataKey="count" radius={[0, 4, 4, 0]} maxBarSize={18}>
                    {data.lifecycleStates.map((st) => (
                      <Cell
                        key={st.state}
                        fill={
                          st.state === "failed"
                            ? "#ef4444"
                            : st.state === "active" || st.state === "running"
                              ? "#10b981"
                              : "#78716c"
                        }
                      />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>
      </div>

      {/* Top Repos + Lifecycle Errors */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
            <div>
              <h3 className="text-sm font-medium text-foreground">
                Top repositories built on Entry
              </h3>
              <p className="text-xs text-muted-foreground">
                Most active GitHub repositories by workspace count
              </p>
            </div>
            {data.topRepos.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  const header =
                    "repository,workspaces,prs_opened,prs_merged,lines_added,lines_removed";
                  const rows = data.topRepos.map((r) =>
                    [
                      JSON.stringify(r.repo),
                      r.sessions,
                      r.prsOpened,
                      r.prsMerged,
                      r.linesAdded,
                      r.linesRemoved,
                    ].join(","),
                  );
                  const blob = new Blob([[header, ...rows].join("\n")], {
                    type: "text/csv;charset=utf-8",
                  });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = `top-repositories-${new Date().toISOString().slice(0, 10)}.csv`;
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
          <div className="overflow-x-auto">
            {data.topRepos.length === 0 ? (
              <div className="p-6 text-center text-xs text-muted-foreground">
                No GitHub repositories linked yet
              </div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border bg-muted/30 text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">Repository</th>
                    <th className="px-4 py-2.5 text-right font-medium">
                      Workspaces
                    </th>
                    <th className="px-4 py-2.5 text-right font-medium">
                      Lines +/-
                    </th>
                    <th className="px-4 py-2.5 text-right font-medium">PRs</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/60 font-mono tabular-nums">
                  {data.topRepos.map((repo) => (
                    <tr key={repo.repo} className="hover:bg-muted/20">
                      <td className="max-w-[200px] truncate px-4 py-2.5 text-foreground">
                        {repo.repo}
                      </td>
                      <td className="px-4 py-2.5 text-right text-foreground">
                        {formatCount(repo.sessions)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-right">
                        <span className="text-emerald-600 dark:text-emerald-400">
                          +{formatCount(repo.linesAdded)}
                        </span>{" "}
                        <span className="text-destructive">
                          -{formatCount(repo.linesRemoved)}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-right text-muted-foreground">
                        {formatCount(repo.prsMerged)} /{" "}
                        {formatCount(repo.prsOpened)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="border-b border-border px-4 py-3">
            <h3 className="text-sm font-medium text-foreground">
              Sandbox lifecycle errors
            </h3>
            <p className="text-xs text-muted-foreground">
              Deduplicated provisioning and VM errors across sessions
            </p>
          </div>
          <div className="overflow-x-auto">
            {data.recentErrors.length === 0 ? (
              <div className="p-6 text-center text-xs text-muted-foreground">
                Zero sandbox lifecycle errors recorded
              </div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border bg-muted/30 text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">Error</th>
                    <th className="px-4 py-2.5 text-right font-medium">
                      Count
                    </th>
                    <th className="px-4 py-2.5 text-right font-medium">
                      Last seen
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/60 font-mono tabular-nums">
                  {data.recentErrors.map((err, idx) => (
                    <tr key={idx} className="hover:bg-muted/20">
                      <td className="max-w-xs truncate px-4 py-2.5 text-destructive">
                        <span title={err.error}>{err.error}</span>
                      </td>
                      <td className="px-4 py-2.5 text-right text-foreground">
                        {formatCount(err.count)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-right text-muted-foreground">
                        {formatRelative(err.lastSeenAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
