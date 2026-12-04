"use client";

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
import {
  Download,
  FolderGit2,
  Layers,
  MessageSquarePlus,
  Sliders,
  Triangle,
} from "lucide-react";
import type {
  AdminAdoptionAnalytics,
  DailyCompactionPoint,
  FeatureAdoptionRow,
} from "@/lib/db/admin-adoption-analytics";

function formatCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function FeatureTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: FeatureAdoptionRow }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="min-w-[180px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-1.5 font-medium text-foreground">{row.feature}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Enabled users</span>
          <span className="font-medium text-foreground">
            {formatCount(row.enabledUsers)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Adoption</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {row.adoptionPct.toFixed(1)}%
          </span>
        </div>
      </div>
    </div>
  );
}

function CompactionTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: DailyCompactionPoint }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="min-w-[196px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-1.5 font-mono font-medium text-foreground">{row.date}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Compactions</span>
          <span className="font-medium text-foreground">
            {formatCount(row.events)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">
            Tokens reclaimed
          </span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {formatCount(row.tokensReclaimed)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Tools pruned</span>
          <span className="text-muted-foreground">
            {formatCount(row.toolsPruned)}
          </span>
        </div>
      </div>
    </div>
  );
}

export function AdminAdoptionAnalyticsPanel({
  windowRange = "30d",
}: {
  windowRange?: string;
} = {}) {
  const [data, setData] = useState<AdminAdoptionAnalytics | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetch(
      `/api/admin/adoption-analytics?window=${encodeURIComponent(windowRange)}`,
      { cache: "no-store" },
    )
      .then((res) => (res.ok ? res.json() : null))
      .then((json: AdminAdoptionAnalytics | null) => {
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
            <div className="h-3 w-24 rounded bg-muted/60" />
            <div className="mt-3 h-6 w-16 rounded bg-muted/70" />
          </div>
        ))}
      </div>
    );
  }

  if (!data) return null;

  const permTotal = Math.max(
    1,
    data.permissionModes.reduce((s, r) => s + r.count, 0),
  );

  return (
    <div className="space-y-4">
      {/* Ecosystem & preferences KPI strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Configured profiles
            </span>
            <Sliders
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(data.configuredUsers)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Saved user preference rows
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Vercel project links
            </span>
            <Triangle
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(data.platformEcosystem.vercelLinkedProjects)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCount(data.platformEcosystem.vercelLinkedUsers)} distinct
            users
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Indexed GitHub repos
            </span>
            <FolderGit2
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(data.platformEcosystem.indexedGithubRepos)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCount(data.platformEcosystem.indexedGithubUsers)} users
            indexed
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Live steering inbox
            </span>
            <MessageSquarePlus
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(data.platformEcosystem.steeringMessagesTotal)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            Across {formatCount(data.platformEcosystem.steeringChatsDistinct)}{" "}
            chats
          </p>
        </div>
      </div>

      {/* Feature adoption & Compaction trend charts */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="overflow-hidden rounded-xl border border-border bg-card lg:col-span-6">
          <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
            <div>
              <h3 className="text-sm font-medium text-foreground">
                Feature opt-in adoption
              </h3>
              <p className="text-xs text-muted-foreground">
                Percentage of configured user profiles enabling each workflow
                setting
              </p>
            </div>
            {data.featureAdoption.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  const header = ["feature", "enabled_users", "adoption_pct"];
                  const csvRows = [
                    header.join(","),
                    ...data.featureAdoption.map((row) =>
                      [
                        JSON.stringify(row.feature),
                        row.enabledUsers,
                        row.adoptionPct.toFixed(1),
                      ].join(","),
                    ),
                  ];
                  const blob = new Blob([csvRows.join("\n")], {
                    type: "text/csv;charset=utf-8",
                  });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = `entry-feature-adoption-${new Date().toISOString().slice(0, 10)}.csv`;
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
            <div className="h-60 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={data.featureAdoption}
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
                    dataKey="feature"
                    width={124}
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                    content={<FeatureTooltip />}
                  />
                  <Bar
                    dataKey="adoptionPct"
                    fill="#10b981"
                    radius={[0, 4, 4, 0]}
                    maxBarSize={18}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-border bg-card lg:col-span-6">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
            <div className="flex items-center gap-2">
              <Layers
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              <div>
                <h3 className="text-sm font-medium text-foreground">
                  Context compaction trend ({windowRange})
                </h3>
                <p className="text-xs text-muted-foreground">
                  {formatCount(data.compaction.events30d)} events ·{" "}
                  {formatCount(data.compaction.tokensReclaimed30d)} tokens
                  reclaimed ({windowRange})
                </p>
              </div>
            </div>
            <span className="font-mono text-xs tabular-nums text-emerald-600 dark:text-emerald-400">
              {data.compaction.avgSavingsPct30d.toFixed(1)}% avg saved
            </span>
          </div>
          <div className="p-4">
            <div className="h-60 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart
                  data={data.compaction.daily14d}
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
                    minTickGap={16}
                  />
                  <YAxis
                    yAxisId="tokens"
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    width={64}
                    tickFormatter={(v: number) => formatCount(v)}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                    content={<CompactionTooltip />}
                  />
                  <Area
                    yAxisId="tokens"
                    type="monotone"
                    dataKey="tokensReclaimed"
                    stroke="#10b981"
                    strokeWidth={2}
                    fill="#10b981"
                    fillOpacity={0.14}
                  />
                  <Bar
                    yAxisId="tokens"
                    dataKey="events"
                    fill="#78716c"
                    radius={[3, 3, 0, 0]}
                    maxBarSize={14}
                  />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>
      </div>

      {/* Permission modes & Preferred default models */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-xl border border-border bg-card p-4">
          <h4 className="text-sm font-medium text-foreground">
            Permission mode posture
          </h4>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Tool execution safety mode selected in user preferences
          </p>
          <div className="mt-3 space-y-2">
            {data.permissionModes.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No permission preferences saved yet
              </p>
            ) : (
              data.permissionModes.map((row) => {
                const pct = Math.round((row.count / permTotal) * 100);
                return (
                  <div
                    key={row.label}
                    className="flex items-center justify-between rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs"
                  >
                    <span className="font-mono font-medium text-foreground">
                      {row.label}
                    </span>
                    <span className="font-mono tabular-nums text-muted-foreground">
                      {formatCount(row.count)} ({pct}%)
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <h4 className="text-sm font-medium text-foreground">
            Preferred default models
          </h4>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Top explicit default models configured by users
          </p>
          <div className="mt-3 space-y-2">
            {data.preferredModels.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                All users are on platform default
              </p>
            ) : (
              data.preferredModels.map((row) => (
                <div
                  key={row.label}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs"
                >
                  <span className="truncate font-mono text-foreground">
                    {row.label}
                  </span>
                  <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                    {formatCount(row.count)} users
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
