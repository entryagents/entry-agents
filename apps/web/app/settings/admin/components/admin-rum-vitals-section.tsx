"use client";

import Link from "next/link";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Cpu, Download, Gauge, Radio } from "lucide-react";
import type {
  HardwareTelemetrySummary,
  LiveOnlineVisitorRow,
  RouteWebVitalsRow,
  WebVitalsSummary,
} from "@/lib/db/admin-product-analytics";

function formatCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function formatRelative(iso: string): string {
  const diffSec = Math.max(
    0,
    Math.round((Date.now() - new Date(iso).getTime()) / 1000),
  );
  if (diffSec < 60) return `${diffSec}s ago`;
  return `${Math.floor(diffSec / 60)}m ago`;
}

interface VitalBarPoint {
  metric: string;
  label: string;
  ms: number;
  goodLimitMs: number;
  poorLimitMs: number;
  status: "good" | "needs_work" | "poor";
}

function vitalColor(status: VitalBarPoint["status"]): string {
  if (status === "good") return "#10b981";
  if (status === "needs_work") return "#f59e0b";
  return "#ef4444";
}

function classifyVital(
  ms: number,
  goodLimit: number,
  poorLimit: number,
): VitalBarPoint["status"] {
  if (ms <= goodLimit) return "good";
  if (ms <= poorLimit) return "needs_work";
  return "poor";
}

function VitalsTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: VitalBarPoint }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="min-w-[180px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-1.5 font-medium text-foreground">{row.label}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">P75 observed</span>
          <span className="font-medium text-foreground">
            {formatCount(row.ms)} ms
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Good target</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            &le; {formatCount(row.goodLimitMs)} ms
          </span>
        </div>
      </div>
    </div>
  );
}

export function AdminRumVitalsSection({
  onlineNowCount,
  onlineAuthedCount,
  onlineSessions,
  webVitals,
  routeVitals,
  hardware,
}: {
  onlineNowCount: number;
  onlineAuthedCount: number;
  onlineSessions: LiveOnlineVisitorRow[];
  webVitals: WebVitalsSummary;
  routeVitals: RouteWebVitalsRow[];
  hardware: HardwareTelemetrySummary;
}) {
  const vitalBars: VitalBarPoint[] = [];
  if (webVitals.p75TtfbMs !== null) {
    vitalBars.push({
      metric: "TTFB",
      label: "Time to first byte",
      ms: webVitals.p75TtfbMs,
      goodLimitMs: 800,
      poorLimitMs: 1800,
      status: classifyVital(webVitals.p75TtfbMs, 800, 1800),
    });
  }
  if (webVitals.p75FcpMs !== null) {
    vitalBars.push({
      metric: "FCP",
      label: "First contentful paint",
      ms: webVitals.p75FcpMs,
      goodLimitMs: 1800,
      poorLimitMs: 3000,
      status: classifyVital(webVitals.p75FcpMs, 1800, 3000),
    });
  }
  if (webVitals.p75LcpMs !== null) {
    vitalBars.push({
      metric: "LCP",
      label: "Largest contentful paint",
      ms: webVitals.p75LcpMs,
      goodLimitMs: 2500,
      poorLimitMs: 4000,
      status: classifyVital(webVitals.p75LcpMs, 2500, 4000),
    });
  }
  if (webVitals.p75InpMs !== null) {
    vitalBars.push({
      metric: "INP",
      label: "Interaction to next paint",
      ms: webVitals.p75InpMs,
      goodLimitMs: 200,
      poorLimitMs: 500,
      status: classifyVital(webVitals.p75InpMs, 200, 500),
    });
  }

  return (
    <div className="space-y-4">
      {/* Live Online Presence (last 5 minutes) */}
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <Radio className="size-4 text-emerald-500" strokeWidth={1.5} />
            <div>
              <h3 className="text-sm font-medium text-foreground">
                Active online now (last 5m)
              </h3>
              <p className="text-xs text-muted-foreground">
                Live visitors and signed-in accounts currently navigating the
                app
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3 font-mono text-xs tabular-nums">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-emerald-600 dark:text-emerald-400">
              <span className="size-1.5 rounded-full bg-emerald-500" />
              {formatCount(onlineNowCount)} active
            </span>
            <span className="text-muted-foreground">
              {formatCount(onlineAuthedCount)} signed in
            </span>
          </div>
        </div>

        {onlineSessions.length === 0 ? (
          <div className="p-6 text-center text-xs text-muted-foreground">
            No active page beacons observed in the last 5 minutes
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[600px] text-left text-xs">
              <thead>
                <tr className="border-b border-border/70 bg-muted/20 text-muted-foreground">
                  <th className="px-4 py-2 font-medium">User / visitor</th>
                  <th className="px-3 py-2 font-medium">Current route</th>
                  <th className="px-3 py-2 font-medium">Location</th>
                  <th className="px-3 py-2 font-medium">Client</th>
                  <th className="px-4 py-2 text-right font-medium">Seen</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {onlineSessions.map((s) => (
                  <tr key={s.key} className="hover:bg-muted/20">
                    <td className="px-4 py-2.5">
                      {s.userId ? (
                        <Link
                          href={`/settings/admin/users/${s.userId}`}
                          className="font-medium text-foreground hover:underline"
                        >
                          {s.userName || s.userEmail || s.userId.slice(0, 10)}
                        </Link>
                      ) : (
                        <span className="font-mono text-muted-foreground">
                          Visitor {s.key.slice(2, 10)}
                        </span>
                      )}
                      {s.plan ? (
                        <span className="ml-2 rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                          {s.plan}
                        </span>
                      ) : null}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-foreground">
                      {s.path}
                    </td>
                    <td className="px-3 py-2.5 text-muted-foreground">
                      {[s.city, s.country].filter(Boolean).join(", ") || "—"}
                    </td>
                    <td className="px-3 py-2.5 text-muted-foreground">
                      {[s.deviceType, s.browser].filter(Boolean).join(" · ") ||
                        "—"}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                      {formatRelative(s.lastSeenAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Core Web Vitals (RUM) & Client Hardware */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="overflow-hidden rounded-xl border border-border bg-card lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
            <div className="flex items-center gap-2">
              <Gauge
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              <div>
                <h3 className="text-sm font-medium text-foreground">
                  Core Web Vitals (30d P75)
                </h3>
                <p className="text-xs text-muted-foreground">
                  Real browser performance collected on page hide across{" "}
                  {formatCount(webVitals.samples)} samples
                </p>
              </div>
            </div>
            <div className="flex items-center gap-3 font-mono text-xs tabular-nums text-muted-foreground">
              {webVitals.p75Cls !== null ? (
                <span>CLS {webVitals.p75Cls.toFixed(3)}</span>
              ) : null}
              {webVitals.avgDwellSec !== null ? (
                <span>Avg dwell {formatCount(webVitals.avgDwellSec)}s</span>
              ) : null}
            </div>
          </div>

          <div className="space-y-4 p-4">
            {vitalBars.length === 0 ? (
              <div className="rounded-lg border border-dashed py-10 text-center text-xs text-muted-foreground">
                Collecting real user Web Vitals samples as visitors navigate
              </div>
            ) : (
              <div className="h-48 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={vitalBars}
                    layout="vertical"
                    margin={{ top: 4, right: 20, left: 4, bottom: 0 }}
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
                      tickFormatter={(v: number) => `${formatCount(v)}ms`}
                    />
                    <YAxis
                      type="category"
                      dataKey="metric"
                      width={48}
                      tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <Tooltip
                      cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                      content={<VitalsTooltip />}
                    />
                    <Bar dataKey="ms" radius={[0, 4, 4, 0]} maxBarSize={22}>
                      {vitalBars.map((row) => (
                        <Cell key={row.metric} fill={vitalColor(row.status)} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}

            {routeVitals.length > 0 ? (
              <div className="overflow-x-auto border-t border-border/70 pt-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    Per-route P75 vitals
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      const header = [
                        "path",
                        "samples",
                        "p75_ttfb_ms",
                        "p75_lcp_ms",
                        "p75_cls",
                      ];
                      const csvRows = [
                        header.join(","),
                        ...routeVitals.map((r) =>
                          [
                            JSON.stringify(r.path),
                            r.samples,
                            r.p75TtfbMs ?? "",
                            r.p75LcpMs ?? "",
                            r.p75Cls !== null ? r.p75Cls.toFixed(3) : "",
                          ].join(","),
                        ),
                      ];
                      const blob = new Blob([csvRows.join("\n")], {
                        type: "text/csv;charset=utf-8",
                      });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement("a");
                      a.href = url;
                      a.download = `entry-route-web-vitals-${new Date().toISOString().slice(0, 10)}.csv`;
                      a.click();
                      URL.revokeObjectURL(url);
                    }}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                  >
                    <Download className="size-3.5" strokeWidth={1.5} />
                    Export CSV
                  </button>
                </div>
                <table className="w-full min-w-[420px] text-left text-xs">
                  <thead>
                    <tr className="border-b border-border/60 text-muted-foreground">
                      <th className="py-1.5 pr-3 font-medium">Route</th>
                      <th className="py-1.5 px-2 text-right font-medium">
                        Samples
                      </th>
                      <th className="py-1.5 px-2 text-right font-medium">
                        P75 TTFB
                      </th>
                      <th className="py-1.5 px-2 text-right font-medium">
                        P75 LCP
                      </th>
                      <th className="py-1.5 pl-2 text-right font-medium">
                        P75 CLS
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/50 font-mono tabular-nums">
                    {routeVitals.map((r) => (
                      <tr key={r.path}>
                        <td className="py-2 pr-3 text-foreground">{r.path}</td>
                        <td className="py-2 px-2 text-right text-muted-foreground">
                          {formatCount(r.samples)}
                        </td>
                        <td className="py-2 px-2 text-right text-muted-foreground">
                          {r.p75TtfbMs !== null
                            ? `${formatCount(r.p75TtfbMs)}ms`
                            : "—"}
                        </td>
                        <td className="py-2 px-2 text-right text-foreground">
                          {r.p75LcpMs !== null
                            ? `${formatCount(r.p75LcpMs)}ms`
                            : "—"}
                        </td>
                        <td className="py-2 pl-2 text-right text-muted-foreground">
                          {r.p75Cls !== null ? r.p75Cls.toFixed(3) : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
        </div>

        {/* Client Hardware & Timezones */}
        <div className="overflow-hidden rounded-xl border border-border bg-card lg:col-span-5">
          <div className="flex items-center gap-2 border-b border-border px-4 py-3">
            <Cpu className="size-4 text-muted-foreground" strokeWidth={1.5} />
            <div>
              <h3 className="text-sm font-medium text-foreground">
                Client hardware &amp; timezones
              </h3>
              <p className="text-xs text-muted-foreground">
                Device cores, memory, HiDPI displays, and IANA timezones
              </p>
            </div>
          </div>

          <div className="space-y-4 p-4">
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-lg border border-border/70 bg-muted/20 p-3">
                <span className="text-[11px] text-muted-foreground">
                  Avg CPU cores
                </span>
                <p className="mt-1 font-mono text-lg font-medium tabular-nums text-foreground">
                  {hardware.avgCpuCores !== null
                    ? `${hardware.avgCpuCores.toFixed(1)}`
                    : "—"}
                </p>
              </div>
              <div className="rounded-lg border border-border/70 bg-muted/20 p-3">
                <span className="text-[11px] text-muted-foreground">
                  Avg device RAM
                </span>
                <p className="mt-1 font-mono text-lg font-medium tabular-nums text-foreground">
                  {hardware.avgMemoryGb !== null
                    ? `${hardware.avgMemoryGb.toFixed(1)} GB`
                    : "—"}
                </p>
              </div>
              <div className="rounded-lg border border-border/70 bg-muted/20 p-3">
                <span className="text-[11px] text-muted-foreground">
                  HiDPI / Retina
                </span>
                <p className="mt-1 font-mono text-lg font-medium tabular-nums text-foreground">
                  {hardware.retinaPct}%
                </p>
              </div>
              <div className="rounded-lg border border-border/70 bg-muted/20 p-3">
                <span className="text-[11px] text-muted-foreground">
                  Reduced motion
                </span>
                <p className="mt-1 font-mono text-lg font-medium tabular-nums text-foreground">
                  {hardware.reducedMotionPct}%
                </p>
              </div>
            </div>

            <div className="border-t border-border/70 pt-3">
              <p className="mb-2 text-xs font-medium text-muted-foreground">
                Top client timezones
              </p>
              {hardware.topTimezones.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  No timezone beacons recorded yet
                </p>
              ) : (
                <div className="space-y-1.5">
                  {hardware.topTimezones.map((tz) => (
                    <div
                      key={tz.label}
                      className="flex items-center justify-between text-xs"
                    >
                      <span className="truncate font-mono text-foreground">
                        {tz.label}
                      </span>
                      <span className="font-mono tabular-nums text-muted-foreground">
                        {formatCount(tz.count)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
