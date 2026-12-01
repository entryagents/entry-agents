"use client";

import { Download, Globe, MapPin, Users } from "lucide-react";
import { useEffect, useState } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type {
  AdminAudienceAnalytics,
  AudienceCountRow,
  AudienceGrowthDay,
} from "@/app/api/admin/audience-analytics/route";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { AdminStatCard } from "../admin-stat-card";

function GrowthTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: AudienceGrowthDay }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  return (
    <div className="min-w-[165px] rounded-lg border border-border bg-popover/95 p-2.5 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-1.5 font-medium text-foreground">{row.date}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Active users</span>
          <span className="font-medium text-foreground">
            {row.activeUsers.toLocaleString("en-US")}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">New signups</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            +{row.signups.toLocaleString("en-US")}
          </span>
        </div>
      </div>
    </div>
  );
}

function CountryTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: AudienceCountRow }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="rounded-lg border border-border bg-popover/95 px-3 py-2 text-xs shadow-md backdrop-blur-xs">
      <p className="font-medium text-foreground">{row.label}</p>
      <p className="mt-0.5 font-mono tabular-nums text-muted-foreground">
        {row.count.toLocaleString("en-US")} users
      </p>
    </div>
  );
}

function BreakdownList({
  title,
  description,
  rows,
  emptyLabel = "Waiting for traffic",
}: {
  title: string;
  description: string;
  rows: AudienceCountRow[];
  emptyLabel?: string;
}) {
  const total = rows.reduce((s, r) => s + r.count, 0);
  const max = Math.max(1, ...rows.map((r) => r.count));

  return (
    <Card className="rounded-xl border-border/70">
      <CardHeader className="pb-3">
        <CardTitle className="text-sm font-medium">{title}</CardTitle>
        <CardDescription className="text-xs">{description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2.5">
        {rows.length === 0 ? (
          <p className="text-xs text-muted-foreground">{emptyLabel}</p>
        ) : (
          rows.map((row) => {
            const pct = total > 0 ? Math.round((row.count / total) * 100) : 0;
            const barWidth = Math.max(4, Math.round((row.count / max) * 100));
            return (
              <div key={row.key} className="space-y-1">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="truncate font-medium text-foreground">
                    {row.label}
                  </span>
                  <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                    {row.count.toLocaleString("en-US")}{" "}
                    <span className="text-muted-foreground/70">({pct}%)</span>
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted/60">
                  <div
                    className="h-full rounded-full bg-foreground/65 transition-[width] duration-200"
                    style={{ width: `${barWidth}%` }}
                  />
                </div>
              </div>
            );
          })
        )}
      </CardContent>
    </Card>
  );
}

export function AdminAudienceGeoPanel() {
  const [data, setData] = useState<AdminAudienceAnalytics | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/admin/audience-analytics", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: AdminAudienceAnalytics | null) => {
        if (!cancelled && json) setData(json);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  if (!data) {
    return null;
  }

  return (
    <div className="space-y-4">
      {/* Audience KPIs */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <AdminStatCard
          label="Total users"
          value={data.totalUsers.toLocaleString("en-US")}
        />
        <AdminStatCard
          label="Daily active (24h)"
          value={data.dau.toLocaleString("en-US")}
        />
        <AdminStatCard
          label="Weekly active (7d)"
          value={data.wau.toLocaleString("en-US")}
        />
        <AdminStatCard
          label="Monthly active (30d)"
          value={data.mau.toLocaleString("en-US")}
        />
        <AdminStatCard
          label="Countries tracked"
          value={data.countriesTracked.toLocaleString("en-US")}
          description={`${data.mobileSharePct}% mobile`}
        />
      </div>

      {/* Growth + Countries charts */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="rounded-xl border-border/70">
          <CardHeader className="pb-2">
            <div className="flex items-center gap-2">
              <Users
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              <CardTitle className="text-base font-medium">
                Active users &amp; signups (30d)
              </CardTitle>
            </div>
            <CardDescription className="text-xs">
              Daily active accounts and new registrations
            </CardDescription>
          </CardHeader>
          <CardContent className="pt-2">
            <div className="h-[240px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart
                  data={data.growth30d}
                  margin={{ top: 8, right: 12, left: 0, bottom: 0 }}
                >
                  <defs>
                    <linearGradient id="dauGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop
                        offset="0%"
                        stopColor="#78716c"
                        stopOpacity={0.28}
                      />
                      <stop offset="100%" stopColor="#78716c" stopOpacity={0} />
                    </linearGradient>
                    <linearGradient
                      id="signupsGrad"
                      x1="0"
                      y1="0"
                      x2="0"
                      y2="1"
                    >
                      <stop
                        offset="0%"
                        stopColor="#10b981"
                        stopOpacity={0.32}
                      />
                      <stop offset="100%" stopColor="#10b981" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid
                    strokeDasharray="3 3"
                    vertical={false}
                    stroke="currentColor"
                    strokeOpacity={0.1}
                  />
                  <XAxis
                    dataKey="date"
                    tickLine={false}
                    axisLine={false}
                    minTickGap={24}
                    tickFormatter={(v: string) => v.slice(5)}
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
                    width={46}
                    allowDecimals={false}
                    tickFormatter={(v: number) =>
                      Math.round(v).toLocaleString("en-US")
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
                      stroke: "currentColor",
                      strokeOpacity: 0.2,
                      strokeDasharray: "3 3",
                    }}
                    content={<GrowthTooltip />}
                  />
                  <Area
                    type="monotone"
                    dataKey="activeUsers"
                    stroke="#78716c"
                    strokeWidth={2}
                    fill="url(#dauGrad)"
                  />
                  <Area
                    type="monotone"
                    dataKey="signups"
                    stroke="#10b981"
                    strokeWidth={2}
                    fill="url(#signupsGrad)"
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </CardContent>
        </Card>

        <Card className="rounded-xl border-border/70">
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Globe
                  className="size-4 text-muted-foreground"
                  strokeWidth={1.5}
                />
                <CardTitle className="text-base font-medium">
                  Top countries
                </CardTitle>
              </div>
              {data.countries.length > 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    const header = "country,users";
                    const rows = data.countries.map((c) =>
                      [JSON.stringify(c.label), c.count].join(","),
                    );
                    const blob = new Blob([[header, ...rows].join("\n")], {
                      type: "text/csv;charset=utf-8",
                    });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement("a");
                    a.href = url;
                    a.download = `audience-countries-${new Date().toISOString().slice(0, 10)}.csv`;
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
            <CardDescription className="text-xs">
              Geographic distribution captured from live user traffic
            </CardDescription>
          </CardHeader>
          <CardContent className="pt-2">
            {data.countries.length === 0 ? (
              <div className="flex h-[240px] flex-col items-center justify-center gap-2 text-center">
                <MapPin
                  className="size-5 text-muted-foreground/60"
                  strokeWidth={1.5}
                />
                <p className="text-sm text-muted-foreground">
                  Country tracking is active — data populates automatically as
                  users visit
                </p>
              </div>
            ) : (
              <div className="h-[240px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={data.countries}
                    layout="vertical"
                    margin={{ top: 4, right: 16, left: 12, bottom: 0 }}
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
                      allowDecimals={false}
                      tickFormatter={(v: number) =>
                        Math.round(v).toLocaleString("en-US")
                      }
                      tick={{
                        fontSize: 11,
                        fill: "currentColor",
                        opacity: 0.55,
                        fontFamily: "var(--font-mono, monospace)",
                      }}
                    />
                    <YAxis
                      type="category"
                      dataKey="label"
                      tickLine={false}
                      axisLine={false}
                      width={130}
                      tick={{
                        fontSize: 11,
                        fill: "currentColor",
                        opacity: 0.75,
                      }}
                    />
                    <Tooltip
                      cursor={{ fill: "currentColor", fillOpacity: 0.05 }}
                      content={<CountryTooltip />}
                    />
                    <Bar
                      dataKey="count"
                      fill="#78716c"
                      fillOpacity={0.8}
                      radius={[0, 4, 4, 0]}
                      barSize={16}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Devices, Browsers, OS, Plans & Cities */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <BreakdownList
          title="Devices"
          description="Desktop vs mobile vs tablet"
          rows={data.devices}
        />
        <BreakdownList
          title="Browsers"
          description="Detected client browsers"
          rows={data.browsers}
        />
        <BreakdownList
          title="Operating systems"
          description="Client OS distribution"
          rows={data.operatingSystems}
        />
        <BreakdownList
          title="Plan distribution"
          description="Free, Plus, and Builder accounts"
          rows={data.plans}
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <BreakdownList
          title="Languages & locales"
          description="Browser Accept-Language preferences"
          rows={data.locales ?? []}
          emptyLabel="Populates automatically on visits"
        />
        <BreakdownList
          title="Acquisition referrers"
          description="First external referring domain"
          rows={data.referrers ?? []}
          emptyLabel="Direct or not yet captured"
        />
        <BreakdownList
          title="Top networks (ASN)"
          description="Autonomous system numbers across visitors"
          rows={data.asns ?? []}
          emptyLabel="Populates automatically on visits"
        />
      </div>

      {data.cities.length > 0 || data.timezones.length > 0 ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <BreakdownList
            title="Top cities"
            description="Most active user cities"
            rows={data.cities}
          />
          <BreakdownList
            title="Top timezones"
            description="User local timezones"
            rows={data.timezones}
          />
        </div>
      ) : null}
    </div>
  );
}
