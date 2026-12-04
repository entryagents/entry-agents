"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  Area,
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Bug, Download, Eye, Moon, Users } from "lucide-react";
import type {
  AdminProductAnalytics,
  DailyTrafficPoint,
  ProductCountRow,
} from "@/lib/db/admin-product-analytics";
import { AdminRumVitalsSection } from "./admin-rum-vitals-section";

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

function TrafficTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: DailyTrafficPoint }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="min-w-[176px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-2 font-mono font-medium text-foreground">{row.date}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Page views</span>
          <span className="font-medium text-foreground">
            {formatCount(row.pageViews)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Visitors</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {formatCount(row.uniqueVisitors)}
          </span>
        </div>
        {row.clientErrors > 0 ? (
          <div className="flex justify-between gap-4">
            <span className="font-sans text-muted-foreground">JS errors</span>
            <span className="text-destructive">
              {formatCount(row.clientErrors)}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function PageTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: ProductCountRow }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="rounded-lg border border-border bg-popover/95 px-3 py-2 text-xs shadow-md backdrop-blur-xs">
      <p className="font-mono font-medium text-foreground">{row.label}</p>
      <p className="mt-0.5 font-mono tabular-nums text-muted-foreground">
        {formatCount(row.count)} views
      </p>
    </div>
  );
}

function MiniListCard({
  title,
  description,
  rows,
  emptyLabel,
}: {
  title: string;
  description: string;
  rows: ProductCountRow[];
  emptyLabel: string;
}) {
  const total = rows.reduce((s, r) => s + r.count, 0);
  const max = Math.max(1, ...rows.map((r) => r.count));

  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <h4 className="text-sm font-medium text-foreground">{title}</h4>
      <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
      <div className="mt-3 space-y-2">
        {rows.length === 0 ? (
          <p className="text-xs text-muted-foreground">{emptyLabel}</p>
        ) : (
          rows.map((row) => {
            const pct = total > 0 ? Math.round((row.count / total) * 100) : 0;
            const width = Math.max(4, Math.round((row.count / max) * 100));
            return (
              <div key={row.label} className="space-y-1">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="truncate font-mono text-foreground">
                    {row.label}
                  </span>
                  <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                    {formatCount(row.count)} ({pct}%)
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted/60">
                  <div
                    className="h-full rounded-full bg-foreground/65"
                    style={{ width: `${width}%` }}
                  />
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

export function AdminProductAnalyticsPanel({
  windowRange = "30d",
}: {
  windowRange?: string;
}) {
  const [data, setData] = useState<AdminProductAnalytics | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    fetch(
      `/api/admin/product-analytics?window=${encodeURIComponent(windowRange)}`,
      { cache: "no-store" },
    )
      .then((res) => (res.ok ? res.json() : null))
      .then((json: AdminProductAnalytics | null) => {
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
        Unable to load traffic &amp; page telemetry
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* KPI strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Page views ({windowRange})
            </span>
            <Eye className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(data.pageViews30d)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Captured via native client beacon
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Unique visitors ({windowRange})
            </span>
            <Users className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(data.uniqueVisitors30d)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Signed-in users &amp; anonymous sessions
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Dark mode share
            </span>
            <Moon className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {data.darkThemePct}%
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Active client theme preference
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Browser JS errors ({windowRange})
            </span>
            <Bug className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <p
            className={`mt-2 font-mono text-2xl font-medium tabular-nums ${
              data.clientErrors30d > 0 ? "text-destructive" : "text-foreground"
            }`}
          >
            {formatCount(data.clientErrors30d)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Uncaught exceptions &amp; rejections
          </p>
        </div>
      </div>

      <AdminRumVitalsSection
        onlineNowCount={data.onlineNowCount}
        onlineAuthedCount={data.onlineAuthedCount}
        onlineSessions={data.onlineSessions}
        webVitals={data.webVitals}
        routeVitals={data.routeVitals}
        hardware={data.hardware}
      />

      {/* Daily Page Views + Top Routes */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="border-b border-border px-4 py-3">
            <h3 className="text-sm font-medium text-foreground">
              Daily page views &amp; visitors ({windowRange})
            </h3>
            <p className="text-xs text-muted-foreground">
              Route traffic across desktop and mobile clients (UTC)
            </p>
          </div>
          <div className="p-4">
            <div className="h-56 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart
                  data={data.daily14d}
                  margin={{ top: 8, right: 12, left: 4, bottom: 0 }}
                >
                  <defs>
                    <linearGradient
                      id="visitorsFill"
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
                    content={<TrafficTooltip />}
                  />
                  <Bar
                    dataKey="pageViews"
                    fill="#78716c"
                    fillOpacity={0.55}
                    radius={[3, 3, 0, 0]}
                    maxBarSize={22}
                  />
                  <Area
                    type="monotone"
                    dataKey="uniqueVisitors"
                    stroke="#10b981"
                    strokeWidth={2}
                    fill="url(#visitorsFill)"
                  />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
            <div>
              <h3 className="text-sm font-medium text-foreground">
                Top routes ({windowRange})
              </h3>
              <p className="text-xs text-muted-foreground">
                Most visited normalized application paths
              </p>
            </div>
            {data.topPages.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  const header = ["path", "views"];
                  const csvRows = [
                    header.join(","),
                    ...data.topPages.map((row) =>
                      [JSON.stringify(row.label), row.count].join(","),
                    ),
                  ];
                  const blob = new Blob([csvRows.join("\n")], {
                    type: "text/csv;charset=utf-8",
                  });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = `entry-top-routes-${windowRange}-${new Date().toISOString().slice(0, 10)}.csv`;
                  a.click();
                  URL.revokeObjectURL(url);
                }}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
              >
                <Download className="size-3.5" strokeWidth={1.5} />
                Export CSV
              </button>
            ) : null}
          </div>
          <div className="p-4">
            {data.topPages.length === 0 ? (
              <div className="flex h-56 items-center justify-center text-xs text-muted-foreground">
                Beacon is live — route metrics populate as visitors navigate
              </div>
            ) : (
              <div className="h-56 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={data.topPages.slice(0, 8)}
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
                      dataKey="label"
                      width={156}
                      tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <Tooltip
                      cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                      content={<PageTooltip />}
                    />
                    <Bar
                      dataKey="count"
                      fill="#10b981"
                      radius={[0, 4, 4, 0]}
                      maxBarSize={18}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Breakdowns: Viewports, UTM Sources, Network & Theme */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <MiniListCard
          title="Top viewports"
          description="Real browser window dimensions"
          rows={data.topViewports}
          emptyLabel="Waiting for page views"
        />
        <MiniListCard
          title="UTM sources"
          description="Campaign attribution sources"
          rows={data.topUtmSources}
          emptyLabel="No UTM traffic yet"
        />
        <MiniListCard
          title="UTM campaigns"
          description="Tagged marketing campaigns"
          rows={data.topUtmCampaigns}
          emptyLabel="No UTM campaigns yet"
        />
        <MiniListCard
          title="Network speed"
          description="Browser effective connection type"
          rows={data.networkTypes}
          emptyLabel="Waiting for page views"
        />
      </div>

      {/* Recent Browser JS Errors */}
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div>
            <h3 className="text-sm font-medium text-foreground">
              Recent browser JS errors
            </h3>
            <p className="text-xs text-muted-foreground">
              Uncaught client exceptions &amp; unhandled promise rejections
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="font-mono text-xs tabular-nums text-muted-foreground">
              {formatCount(data.recentClientErrors.length)} recent
            </span>
            {data.recentClientErrors.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  const header = [
                    "id",
                    "path",
                    "error_message",
                    "browser",
                    "os",
                    "country",
                    "user_id",
                    "created_at",
                  ];
                  const csvRows = [
                    header.join(","),
                    ...data.recentClientErrors.map((err) =>
                      [
                        err.id,
                        JSON.stringify(err.path),
                        JSON.stringify(err.errorMessage ?? ""),
                        JSON.stringify(err.browser ?? ""),
                        JSON.stringify(err.os ?? ""),
                        JSON.stringify(err.country ?? ""),
                        err.userId ?? "",
                        err.createdAt,
                      ].join(","),
                    ),
                  ];
                  const blob = new Blob([csvRows.join("\n")], {
                    type: "text/csv;charset=utf-8",
                  });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = `entry-browser-js-errors-${new Date().toISOString().slice(0, 10)}.csv`;
                  a.click();
                  URL.revokeObjectURL(url);
                }}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
              >
                <Download className="size-3.5" strokeWidth={1.5} />
                Export CSV
              </button>
            ) : null}
          </div>
        </div>

        <div className="overflow-x-auto">
          {data.recentClientErrors.length === 0 ? (
            <div className="p-6 text-center text-xs text-muted-foreground">
              Zero browser JS errors reported
            </div>
          ) : (
            <table className="w-full text-left text-xs">
              <thead className="border-b border-border bg-muted/30 text-muted-foreground">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Route</th>
                  <th className="px-4 py-2.5 font-medium">Error</th>
                  <th className="px-4 py-2.5 font-medium">Client</th>
                  <th className="px-4 py-2.5 font-medium">User</th>
                  <th className="px-4 py-2.5 text-right font-medium">When</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {data.recentClientErrors.map((err) => (
                  <tr key={err.id} className="hover:bg-muted/20">
                    <td className="whitespace-nowrap px-4 py-2.5 font-mono text-foreground">
                      {err.path}
                    </td>
                    <td className="max-w-md truncate px-4 py-2.5 font-mono text-destructive">
                      <span title={err.errorMessage}>{err.errorMessage}</span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-muted-foreground">
                      {[err.browser, err.os, err.country]
                        .filter(Boolean)
                        .join(" · ") || "—"}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 font-mono text-muted-foreground">
                      {err.userId ? (
                        <Link
                          href={`/settings/admin/users/${err.userId}`}
                          className="hover:underline"
                        >
                          {err.userId.slice(0, 12)}…
                        </Link>
                      ) : (
                        "Anon"
                      )}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                      {formatRelative(err.createdAt)}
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
