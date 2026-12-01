"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  AlertTriangle,
  Crown,
  Download,
  TrendingUp,
  Users,
} from "lucide-react";
import type {
  AdminRetentionPayload,
  RetentionCurvePoint,
} from "@/lib/db/admin-retention";
import { formatUsd, formatUsdCents } from "@/lib/format-usd";

function formatCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function RetentionCurveTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: RetentionCurvePoint }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  return (
    <div className="min-w-[168px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-1.5 font-mono font-medium text-foreground">{row.week}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Avg retention</span>
          <span className="font-medium text-emerald-600 dark:text-emerald-400">
            {row.avgRetentionPct.toFixed(1)}%
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Cohorts</span>
          <span className="text-muted-foreground">
            {formatCount(row.cohortsSampled)}
          </span>
        </div>
      </div>
    </div>
  );
}

function cohortCellClass(pct: number): string {
  if (pct >= 70) return "bg-emerald-500/25 text-foreground font-medium";
  if (pct >= 40) return "bg-emerald-500/15 text-foreground";
  if (pct >= 15) return "bg-emerald-500/8 text-foreground";
  if (pct > 0) return "bg-muted/40 text-muted-foreground";
  return "text-muted-foreground/50";
}

export function AdminRetentionPanel() {
  const [data, setData] = useState<AdminRetentionPayload | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/admin/retention", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: AdminRetentionPayload | null) => {
        if (!cancelled && json) setData(json);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (loading && !data) {
    return (
      <div className="space-y-4">
        <div className="h-56 rounded-xl border border-border bg-card p-4" />
        <div className="h-64 rounded-xl border border-border bg-card p-4" />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="rounded-xl border border-border bg-card p-6 text-center text-xs text-muted-foreground">
        Unable to load retention cohorts and power users
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Retention Curve + Cohort Matrix */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <div>
              <h3 className="text-sm font-medium text-foreground">
                Average retention curve
              </h3>
              <p className="text-xs text-muted-foreground">
                Weekly return rate from signup week (W0–W7)
              </p>
            </div>
            <TrendingUp
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <div className="p-4">
            <div className="h-56 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart
                  data={data.averageCurve}
                  margin={{ top: 8, right: 12, left: 0, bottom: 0 }}
                >
                  <defs>
                    <linearGradient
                      id="retentionCurveFill"
                      x1="0"
                      y1="0"
                      x2="0"
                      y2="1"
                    >
                      <stop
                        offset="5%"
                        stopColor="#10b981"
                        stopOpacity={0.28}
                      />
                      <stop
                        offset="95%"
                        stopColor="#10b981"
                        stopOpacity={0.02}
                      />
                    </linearGradient>
                  </defs>
                  <CartesianGrid
                    stroke="var(--border)"
                    strokeDasharray="3 3"
                    strokeOpacity={0.55}
                    vertical={false}
                  />
                  <XAxis
                    dataKey="week"
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <YAxis
                    domain={[0, 100]}
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    width={44}
                    tickFormatter={(v: number) => `${v}%`}
                  />
                  <Tooltip
                    cursor={{
                      stroke: "var(--border)",
                      strokeDasharray: "3 3",
                    }}
                    content={<RetentionCurveTooltip />}
                  />
                  <Area
                    type="monotone"
                    dataKey="avgRetentionPct"
                    stroke="#10b981"
                    strokeWidth={2}
                    fill="url(#retentionCurveFill)"
                    activeDot={{ r: 4, strokeWidth: 0 }}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-border bg-card lg:col-span-2">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <div>
              <h3 className="text-sm font-medium text-foreground">
                Weekly signup cohort retention
              </h3>
              <p className="text-xs text-muted-foreground">
                Share of each signup cohort returning in subsequent weeks
              </p>
            </div>
            <div className="flex items-center gap-2">
              {data.cohorts.length > 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    const header = [
                      "cohort_week",
                      "cohort_size",
                      "w0_pct",
                      "w1_pct",
                      "w2_pct",
                      "w3_pct",
                      "w4_pct",
                      "w5_pct",
                      "w6_pct",
                      "w7_pct",
                    ];
                    const csvRows = [
                      header.join(","),
                      ...data.cohorts.map((c) => {
                        const weeks = Array.from({ length: 8 }, (_, idx) => {
                          const cell = c.weeks[idx];
                          return cell != null ? cell.pct.toFixed(1) : "";
                        });
                        return [c.weekStart, c.cohortSize, ...weeks].join(",");
                      }),
                    ];
                    const blob = new Blob([csvRows.join("\n")], {
                      type: "text/csv;charset=utf-8",
                    });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement("a");
                    a.href = url;
                    a.download = `entry-retention-cohorts-${new Date().toISOString().slice(0, 10)}.csv`;
                    a.click();
                    URL.revokeObjectURL(url);
                  }}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                >
                  <Download className="size-3.5" strokeWidth={1.5} />
                  Export CSV
                </button>
              ) : null}
              <Users
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
            </div>
          </div>

          <div className="overflow-x-auto p-4">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-border text-muted-foreground">
                  <th className="py-2 pr-3 font-medium">Cohort week</th>
                  <th className="px-2 py-2 text-right font-medium">Users</th>
                  {Array.from({ length: 8 }).map((_, idx) => (
                    <th
                      key={idx}
                      className="px-2 py-2 text-center font-mono font-medium"
                    >
                      W{idx}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60 font-mono tabular-nums">
                {data.cohorts.map((cohort) => (
                  <tr key={cohort.weekStart}>
                    <td className="whitespace-nowrap py-2 pr-3 font-sans text-foreground">
                      {cohort.label}
                    </td>
                    <td className="px-2 py-2 text-right text-muted-foreground">
                      {formatCount(cohort.cohortSize)}
                    </td>
                    {cohort.weeks.map((cell, idx) => (
                      <td key={idx} className="p-1 text-center">
                        {cell === null ? (
                          <span className="text-muted-foreground/30">—</span>
                        ) : cohort.cohortSize === 0 ? (
                          <span className="text-muted-foreground/40">0%</span>
                        ) : (
                          <div
                            className={`rounded px-1.5 py-1 text-xs ${cohortCellClass(cell.pct)}`}
                            title={`${formatCount(cell.activeUsers)} of ${formatCount(cohort.cohortSize)} users`}
                          >
                            {Math.round(cell.pct)}%
                          </div>
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Power Users + Churn Risk Watchlist */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="overflow-hidden rounded-xl border border-border bg-card lg:col-span-2">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <div className="flex items-center gap-2">
              <Crown
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              <div>
                <h3 className="text-sm font-medium text-foreground">
                  Power users (30d)
                </h3>
                <p className="text-xs text-muted-foreground">
                  Highest-spend and highest-activity accounts over the last 30
                  days
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                Top {formatCount(data.powerUsers.length)}
              </span>
              {data.powerUsers.length > 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    const header =
                      "username,plan,location,active_days_30d,turns_30d,tokens_30d,spend_30d_usd";
                    const rows = data.powerUsers.map((u) =>
                      [
                        JSON.stringify(u.username),
                        u.planName,
                        JSON.stringify(u.location),
                        u.activeDays30d,
                        u.turns30d,
                        u.tokens30d,
                        u.spend30dUsd.toFixed(4),
                      ].join(","),
                    );
                    const blob = new Blob([[header, ...rows].join("\n")], {
                      type: "text/csv;charset=utf-8",
                    });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement("a");
                    a.href = url;
                    a.download = `power-users-30d-${new Date().toISOString().slice(0, 10)}.csv`;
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
            {data.powerUsers.length === 0 ? (
              <div className="p-6 text-center text-xs text-muted-foreground">
                No usage events recorded in the last 30 days
              </div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border bg-muted/30 text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">User</th>
                    <th className="px-4 py-2.5 font-medium">Plan</th>
                    <th className="px-4 py-2.5 text-right font-medium">
                      Active days
                    </th>
                    <th className="px-4 py-2.5 text-right font-medium">
                      Turns
                    </th>
                    <th className="px-4 py-2.5 text-right font-medium">
                      Tokens (30d)
                    </th>
                    <th className="px-4 py-2.5 text-right font-medium">
                      Spend (30d)
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/70">
                  {data.powerUsers.map((user) => (
                    <tr
                      key={user.id}
                      className="transition-colors duration-150 hover:bg-muted/20"
                    >
                      <td className="px-4 py-2.5">
                        <Link
                          href={`/settings/admin/users/${user.id}`}
                          className="font-medium text-foreground hover:underline"
                        >
                          {user.username}
                        </Link>
                        <div className="text-xs text-muted-foreground">
                          {user.location}
                        </div>
                      </td>
                      <td className="px-4 py-2.5">
                        <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 text-xs font-medium text-foreground">
                          {user.planName}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                        {formatCount(user.activeDays30d)}d
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-foreground">
                        {formatCount(user.turns30d)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                        {formatCount(user.tokens30d)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono font-medium tabular-nums text-foreground">
                        {formatUsd(user.spend30dUsd)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <div className="flex items-center gap-2">
              <AlertTriangle
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              <div>
                <h3 className="text-sm font-medium text-foreground">
                  Churn &amp; low-credit watchlist
                </h3>
                <p className="text-xs text-muted-foreground">
                  Paid accounts inactive 7d+ or under $1.00 balance
                </p>
              </div>
            </div>
            <span className="font-mono text-xs tabular-nums text-muted-foreground">
              {formatCount(data.churnRisk.length)}
            </span>
          </div>

          <div className="p-4">
            {data.churnRisk.length === 0 ? (
              <div className="py-6 text-center text-xs text-muted-foreground">
                All paid subscribers are active and funded
              </div>
            ) : (
              <div className="space-y-2">
                {data.churnRisk.map((row) => (
                  <Link
                    key={row.id}
                    href={`/settings/admin/users/${row.id}`}
                    className="block rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5 transition-colors duration-150 hover:bg-muted/40"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="truncate font-medium text-foreground">
                        {row.username}
                      </span>
                      <span className="shrink-0 rounded border border-border bg-background px-1.5 py-0.5 text-xs text-muted-foreground">
                        {row.planName}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2 font-mono text-xs tabular-nums">
                      <span className="text-amber-600 dark:text-amber-400">
                        {row.reason}
                      </span>
                      <span className="text-muted-foreground">
                        {formatUsdCents(row.creditBalanceCents)}
                      </span>
                    </div>
                  </Link>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
