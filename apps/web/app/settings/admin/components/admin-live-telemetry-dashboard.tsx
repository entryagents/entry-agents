"use client";

import {
  Activity,
  AlertTriangle,
  Blocks,
  Box,
  Database,
  DollarSign,
  Gauge,
  Globe,
  Radio,
  RefreshCw,
  Server,
  ShieldCheck,
  Users,
  Wrench,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { AdminAdoptionAnalyticsPanel } from "./admin-adoption-analytics-panel";
import { AdminAudienceGeoPanel } from "./admin-audience-geo-panel";
import { AdminDatabaseTelemetryPanel } from "./admin-database-telemetry-panel";
import { AdminSharesAndMcpPanel } from "./admin-shares-and-mcp-panel";
import { AdminEconomicsPanel } from "./admin-economics-panel";
import { AdminTaskEconomicsPanel } from "./admin-task-economics-panel";
import { AdminLiveFeedPanel } from "./admin-live-feed-panel";
import { AdminProductAnalyticsPanel } from "./admin-product-analytics-panel";
import { AdminSandboxAnalyticsPanel } from "./admin-sandbox-analytics-panel";
import { AdminSecurityAuditPanel } from "./admin-security-audit-panel";
import { AdminSystemsPanel } from "./admin-systems-panel";
import {
  AdminErrorTaxonomyPanel,
  AdminToolsAndFunnelPanel,
} from "./admin-tools-errors-panel";
import { AdminWorkflowSection } from "./admin-workflow-section";
import type {
  AdminTelemetryPayload,
  AdminTelemetryWindow,
} from "@/lib/db/admin-telemetry";
import { ProviderCacheChart } from "./provider-cache-chart";
import {
  formatDurationMs,
  formatUsd,
  TelemetryTimeSeriesPanel,
} from "./telemetry-charts";
import {
  ActiveRunsAndSandboxesPanel,
  ModelPerformanceTable,
} from "./telemetry-live-panels";
import {
  CompactionSecretsBillingPanel,
  McpAndFailuresPanel,
} from "./telemetry-ops-panels";
import {
  IntegrationsAndPipelinePanel,
  PluginsAndTeamsPanel,
} from "./telemetry-plugins-teams-panels";

const formatFullTokens = (value: number) =>
  Math.round(value).toLocaleString("en-US");

type PollIntervalMs = 15000 | 30000 | 60000 | 120000 | 0;
type TelemetrySectionFilter =
  | "all"
  | "feed"
  | "traffic"
  | "audience"
  | "live"
  | "tools"
  | "errors"
  | "systems"
  | "plugins"
  | "sandboxes"
  | "ops";

const ADMIN_TELEMETRY_WINDOWS: readonly AdminTelemetryWindow[] = [
  "1h",
  "24h",
  "7d",
  "14d",
  "30d",
  "2m",
  "3m",
  "4m",
  "5m",
  "6m",
  "7m",
  "8m",
  "9m",
  "10m",
  "11m",
  "1y",
  "2y",
  "all",
];

const ADMIN_TELEMETRY_WINDOW_LABELS: Record<AdminTelemetryWindow, string> = {
  "1h": "1 hour",
  "24h": "24 hours",
  "7d": "7 days",
  "14d": "14 days",
  "30d": "30 days",
  "2m": "2 months",
  "3m": "3 months",
  "4m": "4 months",
  "5m": "5 months",
  "6m": "6 months",
  "7m": "7 months",
  "8m": "8 months",
  "9m": "9 months",
  "10m": "10 months",
  "11m": "11 months",
  "1y": "1 year",
  "2y": "2 years",
  all: "All time",
};

const QUICK_WINDOW_OPTIONS: AdminTelemetryWindow[] = [
  "1h",
  "24h",
  "7d",
  "14d",
  "30d",
  "3m",
  "6m",
  "1y",
  "all",
];
const POLL_OPTIONS: Array<{ value: PollIntervalMs; label: string }> = [
  { value: 15000, label: "15s (fast)" },
  { value: 30000, label: "30s" },
  { value: 60000, label: "1 min" },
  { value: 120000, label: "2 min" },
  { value: 0, label: "Paused" },
];
const SECTION_TABS: Array<{ id: TelemetrySectionFilter; label: string }> = [
  { id: "all", label: "Overview" },
  { id: "feed", label: "Live feed" },
  { id: "traffic", label: "Traffic & pages" },
  { id: "audience", label: "Audience & geo" },
  { id: "live", label: "Live & models" },
  { id: "tools", label: "Tools & funnel" },
  { id: "errors", label: "Errors & economics" },
  { id: "systems", label: "Systems & comms" },
  { id: "plugins", label: "Plugins & teams" },
  { id: "sandboxes", label: "Sandboxes & MCP" },
  { id: "ops", label: "Auth, billing & ops" },
];

const VALID_SECTIONS = new Set<TelemetrySectionFilter>([
  "all",
  "feed",
  "traffic",
  "audience",
  "live",
  "tools",
  "errors",
  "systems",
  "plugins",
  "sandboxes",
  "ops",
]);

function parseSectionFromSearch(search: string): TelemetrySectionFilter {
  const params = new URLSearchParams(search);
  const param = params.get("section") ?? params.get("tab");
  if (param && VALID_SECTIONS.has(param as TelemetrySectionFilter)) {
    return param as TelemetrySectionFilter;
  }
  return "all";
}

export function AdminLiveTelemetryDashboard() {
  const searchParams = useSearchParams();
  const sectionSearch = searchParams.toString();
  const [windowRange, setWindowRange] = useState<AdminTelemetryWindow>("24h");
  const [pollMs, setPollMs] = useState<PollIntervalMs>(60000);
  const [section, setSection] = useState<TelemetrySectionFilter>("all");
  const [data, setData] = useState<AdminTelemetryPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isVisible, setIsVisible] = useState(true);
  const inFlight = useRef<AbortController | null>(null);
  const historicalWindow = !["1h", "24h", "7d", "14d", "30d"].includes(
    windowRange,
  );
  const effectivePollMs =
    historicalWindow && pollMs > 0 ? Math.max(120000, pollMs) : pollMs;

  useEffect(() => {
    setSection(parseSectionFromSearch(sectionSearch));
  }, [sectionSearch]);

  const handleSelectSection = useCallback((next: TelemetrySectionFilter) => {
    setSection(next);
    if (typeof window === "undefined") {
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.delete("tab");
    if (next === "all") {
      url.searchParams.delete("section");
    } else {
      url.searchParams.set("section", next);
    }
    window.history.replaceState(
      null,
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );
  }, []);

  const fetchTelemetry = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (inFlight.current) return;
      const controller = new AbortController();
      inFlight.current = controller;
      if (!opts?.silent) setRefreshing(true);
      try {
        const res = await fetch(
          `/api/admin/telemetry?window=${encodeURIComponent(windowRange)}`,
          { cache: "no-store", signal: controller.signal },
        );
        if (!res.ok)
          throw new Error(`Telemetry request failed (${res.status})`);
        const json = (await res.json()) as AdminTelemetryPayload;
        if (!controller.signal.aborted && inFlight.current === controller) {
          setData(json);
          setError(null);
        }
      } catch (err) {
        if (!controller.signal.aborted && inFlight.current === controller) {
          setError(
            err instanceof Error
              ? err.message
              : "Failed to load admin telemetry",
          );
        }
      } finally {
        if (inFlight.current === controller) {
          inFlight.current = null;
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [windowRange],
  );

  useEffect(() => {
    const onVisibilityChange = () => {
      const visible = document.visibilityState === "visible";
      setIsVisible(visible);
      if (visible && pollMs > 0) void fetchTelemetry({ silent: true });
    };
    setIsVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () =>
      document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [fetchTelemetry, pollMs]);

  useEffect(() => {
    setLoading(true);
    setError(null);
    setData(null);
    void fetchTelemetry();
    return () => {
      const active = inFlight.current;
      inFlight.current = null;
      active?.abort();
    };
  }, [fetchTelemetry]);

  useEffect(() => {
    if (effectivePollMs <= 0 || !isVisible) return;
    let stopped = false;
    let timer: number | undefined;
    const tick = async () => {
      if (document.visibilityState === "visible")
        await fetchTelemetry({ silent: true });
      if (!stopped) timer = window.setTimeout(tick, effectivePollMs);
    };
    timer = window.setTimeout(tick, effectivePollMs);
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [effectivePollMs, isVisible, fetchTelemetry]);

  const liveRunsTotal = data
    ? data.live.statusCounts.running +
      data.live.statusCounts.queued +
      data.live.statusCounts.sleeping +
      data.live.statusCounts.resuming
    : 0;

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-3 rounded-xl border border-border/80 bg-card px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-4">
        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          <span className="flex items-center gap-2 font-medium text-foreground">
            <span
              className={`size-2 rounded-full ${
                !error && data && pollMs > 0 && isVisible
                  ? "bg-emerald-500"
                  : "bg-muted-foreground/50"
              }`}
            />
            {error
              ? data
                ? "Stale telemetry"
                : "Telemetry unavailable"
              : !data
                ? "Loading telemetry"
                : pollMs > 0 && isVisible
                  ? "Live telemetry"
                  : "Polling paused"}
          </span>
          {data && (
            <>
              <Badge
                variant="outline"
                className="gap-1.5 font-mono text-[11px] font-normal tabular-nums"
              >
                <Database
                  className="size-3 text-muted-foreground"
                  strokeWidth={1.5}
                />
                DB {formatFullTokens(data.dbLatencyMs)}ms
              </Badge>
              <button
                type="button"
                onClick={() => handleSelectSection("traffic")}
                className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-[11px] tabular-nums text-emerald-600 transition-colors duration-150 hover:bg-emerald-500/15 dark:text-emerald-400"
                title="View live active users and routes"
              >
                <Radio className="size-3" strokeWidth={1.5} />
                {formatFullTokens(data.live.onlineVisitors5m)} online
              </button>
              <span className="text-muted-foreground tabular-nums">
                Updated{" "}
                {new Date(data.generatedAt).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit",
                })}
              </span>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center rounded-md border border-border/80 bg-muted/20 p-0.5 text-xs">
            {QUICK_WINDOW_OPTIONS.map((w) => (
              <button
                key={w}
                type="button"
                onClick={() => setWindowRange(w)}
                className={`rounded px-2 py-1 font-medium transition-colors duration-150 ${
                  windowRange === w
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {w === "all" ? "All" : w}
              </button>
            ))}
          </div>

          <select
            aria-label="Telemetry time window"
            value={windowRange}
            onChange={(e) =>
              setWindowRange(e.target.value as AdminTelemetryWindow)
            }
            className="h-7 rounded-md border border-border/80 bg-background px-2 text-xs font-medium text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            {ADMIN_TELEMETRY_WINDOWS.map((w) => (
              <option key={w} value={w}>
                {ADMIN_TELEMETRY_WINDOW_LABELS[w]}
              </option>
            ))}
          </select>

          <div className="flex items-center rounded-md border border-border/80 bg-muted/20 p-0.5 text-xs">
            {POLL_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => setPollMs(opt.value)}
                className={`rounded px-2 py-1 font-medium transition-colors duration-150 ${
                  pollMs === opt.value
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void fetchTelemetry()}
            disabled={refreshing}
            className="h-7 gap-1.5 px-2.5 text-xs"
          >
            <RefreshCw
              className={`size-3.5 ${refreshing ? "animate-spin" : ""}`}
              strokeWidth={1.5}
            />
            Refresh
          </Button>
        </div>
      </div>

      {/* Section filter bar (scrollable on mobile) */}
      <div
        role="tablist"
        aria-label="Telemetry table groups"
        className="flex items-center gap-1 overflow-x-auto rounded-lg border border-border/80 bg-muted/20 p-1"
      >
        {SECTION_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={section === tab.id}
            onClick={() => handleSelectSection(tab.id)}
            className={`shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors duration-150 ${
              section === tab.id
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {error && (
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-xs text-destructive">
          {error}
        </div>
      )}

      {loading && !data ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {Array.from({ length: 8 }).map((_, idx) => (
            <Card key={idx} className="rounded-xl">
              <CardHeader className="pb-2">
                <div className="h-3.5 w-24 rounded bg-muted/70" />
              </CardHeader>
              <CardContent>
                <div className="h-7 w-16 rounded bg-muted/70" />
                <div className="mt-2 h-3 w-32 rounded bg-muted/50" />
              </CardContent>
            </Card>
          ))}
        </div>
      ) : (
        data && (
          <>
            <div
              className={
                section === "all" || section === "live"
                  ? "grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4"
                  : "grid grid-cols-1 gap-4 sm:grid-cols-2"
              }
            >
              {(section === "all" ||
                section === "live" ||
                section === "sandboxes") && (
                <Card className="rounded-xl">
                  <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                    <CardTitle className="text-xs font-medium text-muted-foreground">
                      Active runs
                    </CardTitle>
                    <Activity
                      className="size-4 text-muted-foreground"
                      strokeWidth={1.5}
                    />
                  </CardHeader>
                  <CardContent>
                    <div className="font-mono text-2xl font-medium tracking-tight tabular-nums">
                      {formatFullTokens(liveRunsTotal)}
                    </div>
                    <p className="mt-1 font-mono text-xs text-muted-foreground tabular-nums">
                      {formatFullTokens(data.live.statusCounts.running)} running
                      · {formatFullTokens(data.live.totalQueuedPrompts)} queued
                      · {formatFullTokens(data.live.unreadInboxMessages)} inbox
                    </p>
                  </CardContent>
                </Card>
              )}

              {(section === "all" || section === "live") && (
                <Card className="rounded-xl">
                  <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                    <CardTitle className="text-xs font-medium text-muted-foreground">
                      Throughput &amp; spend
                    </CardTitle>
                    <DollarSign
                      className="size-4 text-muted-foreground"
                      strokeWidth={1.5}
                    />
                  </CardHeader>
                  <CardContent>
                    <div className="font-mono text-2xl font-medium tracking-tight tabular-nums">
                      {formatUsd(data.usage.totalSpendUsd)}
                    </div>
                    <p className="mt-1 font-mono text-xs text-muted-foreground tabular-nums">
                      {formatFullTokens(data.usage.totalEvents)} turns (
                      {formatFullTokens(data.usage.webEvents)} web /{" "}
                      {formatFullTokens(data.usage.desktopEvents)} desktop)
                    </p>
                  </CardContent>
                </Card>
              )}

              {(section === "all" || section === "live") && (
                <Card className="rounded-xl">
                  <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                    <CardTitle className="text-xs font-medium text-muted-foreground">
                      Prompt cache
                    </CardTitle>
                    <Zap
                      className="size-4 text-muted-foreground"
                      strokeWidth={1.5}
                    />
                  </CardHeader>
                  <CardContent>
                    <div className="font-mono text-2xl font-medium tracking-tight tabular-nums">
                      {data.cache.overallHitPct.toFixed(1)}%
                    </div>
                    <p className="mt-1 font-mono text-xs text-muted-foreground tabular-nums">
                      {formatFullTokens(data.cache.byProvider.length)} providers
                      · {formatUsd(data.cache.estimatedSavingsUsd)} saved
                    </p>
                  </CardContent>
                </Card>
              )}

              {(section === "all" ||
                section === "live" ||
                section === "ops") && (
                <Card className="rounded-xl">
                  <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                    <CardTitle className="text-xs font-medium text-muted-foreground">
                      Reliability &amp; latency
                    </CardTitle>
                    <Gauge
                      className="size-4 text-muted-foreground"
                      strokeWidth={1.5}
                    />
                  </CardHeader>
                  <CardContent>
                    <div className="font-mono text-2xl font-medium tracking-tight tabular-nums">
                      {data.runs.errorRatePct.toFixed(1)}%{" "}
                      <span className="font-sans text-xs font-normal text-muted-foreground">
                        errors
                      </span>
                    </div>
                    <p className="mt-1 font-mono text-xs text-muted-foreground tabular-nums">
                      P95 {formatDurationMs(data.runs.p95DurationMs)} ·{" "}
                      {formatFullTokens(data.runs.totalSteps)} steps
                    </p>
                  </CardContent>
                </Card>
              )}

              {section === "plugins" && (
                <>
                  <Card className="rounded-xl">
                    <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                      <CardTitle className="text-xs font-medium text-muted-foreground">
                        Plugins &amp; hooks
                      </CardTitle>
                      <Blocks
                        className="size-4 text-muted-foreground"
                        strokeWidth={1.5}
                      />
                    </CardHeader>
                    <CardContent>
                      <div className="font-mono text-2xl font-medium tracking-tight tabular-nums">
                        {formatFullTokens(data.plugins.enabledPluginRows)}{" "}
                        <span className="font-sans text-xs font-normal text-muted-foreground">
                          / {formatFullTokens(data.plugins.builtinCatalogCount)}{" "}
                          built-in
                        </span>
                      </div>
                      <p className="mt-1 font-mono text-xs text-muted-foreground tabular-nums">
                        {formatFullTokens(data.plugins.triggeredInWindow)}{" "}
                        triggered ({data.window}) ·{" "}
                        {formatFullTokens(data.plugins.totalSlashCommands)}{" "}
                        slash cmds
                      </p>
                    </CardContent>
                  </Card>

                  <Card className="rounded-xl">
                    <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                      <CardTitle className="text-xs font-medium text-muted-foreground">
                        Agent teams
                      </CardTitle>
                      <Users
                        className="size-4 text-muted-foreground"
                        strokeWidth={1.5}
                      />
                    </CardHeader>
                    <CardContent>
                      <div className="font-mono text-2xl font-medium tracking-tight tabular-nums">
                        {formatFullTokens(
                          data.teamsAndSubagents.subagentEventsInWindow,
                        )}{" "}
                        <span className="font-sans text-xs font-normal text-muted-foreground">
                          subagent turns
                        </span>
                      </div>
                      <p className="mt-1 font-mono text-xs text-muted-foreground tabular-nums">
                        {formatFullTokens(
                          data.teamsAndSubagents.totalSubagentsSpawned,
                        )}{" "}
                        spawned ·{" "}
                        {formatFullTokens(
                          data.teamsAndSubagents.boardEntriesTotal,
                        )}{" "}
                        board notes
                      </p>
                    </CardContent>
                  </Card>
                </>
              )}

              {section === "sandboxes" && (
                <Card className="rounded-xl">
                  <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                    <CardTitle className="text-xs font-medium text-muted-foreground">
                      Sandboxes &amp; MCP
                    </CardTitle>
                    <Box
                      className="size-4 text-muted-foreground"
                      strokeWidth={1.5}
                    />
                  </CardHeader>
                  <CardContent>
                    <div className="font-mono text-2xl font-medium tracking-tight tabular-nums">
                      {formatFullTokens(data.sandboxes.sessionsRunningStatus)}{" "}
                      <span className="font-sans text-xs font-normal text-muted-foreground">
                        / {formatFullTokens(data.sandboxes.activeCommands)} cmds
                      </span>
                    </div>
                    <p className="mt-1 font-mono text-xs text-muted-foreground tabular-nums">
                      MCP {formatFullTokens(data.mcp.enabledServers)} active ·{" "}
                      {formatFullTokens(data.mcp.totalDiscoveredTools)} tools
                    </p>
                  </CardContent>
                </Card>
              )}

              {section === "ops" && (
                <Card className="rounded-xl">
                  <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                    <CardTitle className="text-xs font-medium text-muted-foreground">
                      Auth, vault &amp; compaction
                    </CardTitle>
                    <ShieldCheck
                      className="size-4 text-muted-foreground"
                      strokeWidth={1.5}
                    />
                  </CardHeader>
                  <CardContent>
                    <div className="font-mono text-2xl font-medium tracking-tight tabular-nums">
                      {formatFullTokens(
                        data.integrationsAndAuth.activeAuthSessions,
                      )}{" "}
                      <span className="font-sans text-xs font-normal text-muted-foreground">
                        live sessions
                      </span>
                    </div>
                    <p className="mt-1 font-mono text-xs text-muted-foreground tabular-nums">
                      {formatFullTokens(data.secrets.totalSecrets)} secrets ·{" "}
                      {formatFullTokens(data.compaction.totalTokensReclaimed)}{" "}
                      reclaimed
                    </p>
                  </CardContent>
                </Card>
              )}
            </div>

            {section === "all" && (
              <>
                <TelemetryTimeSeriesPanel
                  buckets={data.timeSeries}
                  window={data.window}
                />

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  <button
                    type="button"
                    onClick={() => handleSelectSection("traffic")}
                    className="rounded-xl border border-border bg-card p-4 text-left transition-colors duration-150 hover:bg-muted/30"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-muted-foreground">
                        Traffic &amp; pages
                      </span>
                      <Globe
                        className="size-4 text-muted-foreground"
                        strokeWidth={1.5}
                      />
                    </div>
                    <p className="mt-2 text-sm font-medium text-foreground">
                      Page views, viewports &amp; JS errors
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Top routes, themes, UTMs, and client crashes
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleSelectSection("audience")}
                    className="rounded-xl border border-border bg-card p-4 text-left transition-colors duration-150 hover:bg-muted/30"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-muted-foreground">
                        Audience &amp; geo
                      </span>
                      <Users
                        className="size-4 text-muted-foreground"
                        strokeWidth={1.5}
                      />
                    </div>
                    <p className="mt-2 text-sm font-medium text-foreground">
                      Countries, locales, ASNs &amp; devices
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      DAU/WAU/MAU, cities, browsers, and referrers
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleSelectSection("tools")}
                    className="rounded-xl border border-border bg-card p-4 text-left transition-colors duration-150 hover:bg-muted/30"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-muted-foreground">
                        Tools &amp; funnel
                      </span>
                      <Wrench
                        className="size-4 text-muted-foreground"
                        strokeWidth={1.5}
                      />
                    </div>
                    <p className="mt-2 text-sm font-medium text-foreground">
                      Agent tools, activation &amp; depth
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Tool error rates, step depth, and UTC peak hours
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleSelectSection("errors")}
                    className="rounded-xl border border-border bg-card p-4 text-left transition-colors duration-150 hover:bg-muted/30"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-muted-foreground">
                        Errors &amp; economics
                      </span>
                      <AlertTriangle
                        className="size-4 text-muted-foreground"
                        strokeWidth={1.5}
                      />
                    </div>
                    <p className="mt-2 font-mono text-sm font-medium tabular-nums text-foreground">
                      {formatFullTokens(data.runs.failed)} failed ·{" "}
                      {data.runs.errorRatePct.toFixed(1)}% rate
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Error signatures, gross margin, and FEFO lots
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleSelectSection("sandboxes")}
                    className="rounded-xl border border-border bg-card p-4 text-left transition-colors duration-150 hover:bg-muted/30"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-muted-foreground">
                        Sandboxes &amp; MCP
                      </span>
                      <Box
                        className="size-4 text-muted-foreground"
                        strokeWidth={1.5}
                      />
                    </div>
                    <p className="mt-2 font-mono text-sm font-medium tabular-nums text-foreground">
                      {formatFullTokens(data.sandboxes.sessionsRunningStatus)}{" "}
                      active · {formatFullTokens(data.mcp.enabledServers)} MCP
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Workspaces, repos, PR velocity, and MCP servers
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleSelectSection("systems")}
                    className="rounded-xl border border-border bg-card p-4 text-left transition-colors duration-150 hover:bg-muted/30"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-muted-foreground">
                        Systems &amp; comms
                      </span>
                      <Server
                        className="size-4 text-muted-foreground"
                        strokeWidth={1.5}
                      />
                    </div>
                    <p className="mt-2 font-mono text-sm font-medium tabular-nums text-foreground">
                      {formatFullTokens(
                        data.integrationsAndAuth.activeAuthSessions,
                      )}{" "}
                      sessions · {formatFullTokens(data.secrets.totalSecrets)}{" "}
                      secrets
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Emails, billing webhooks, diagnostics, and apps
                    </p>
                  </button>
                </div>

                <ActiveRunsAndSandboxesPanel data={data} />
              </>
            )}

            {section === "feed" && <AdminLiveFeedPanel />}

            {section === "traffic" && (
              <AdminProductAnalyticsPanel windowRange={windowRange} />
            )}

            {section === "audience" && <AdminAudienceGeoPanel />}

            {section === "tools" && (
              <AdminToolsAndFunnelPanel windowRange={windowRange} />
            )}

            {section === "errors" && (
              <div className="space-y-6">
                <AdminTaskEconomicsPanel windowRange={windowRange} />
                <AdminErrorTaxonomyPanel windowRange={windowRange} />
                <AdminEconomicsPanel />
              </div>
            )}

            {section === "systems" && (
              <div className="space-y-6">
                <AdminSystemsPanel />
                <AdminDatabaseTelemetryPanel />
                <AdminSharesAndMcpPanel />
              </div>
            )}

            {section === "live" && (
              <>
                <TelemetryTimeSeriesPanel
                  buckets={data.timeSeries}
                  window={data.window}
                />
                <ProviderCacheChart
                  providers={data.cache.byProvider}
                  overallHitPct={data.cache.overallHitPct}
                  estimatedSavingsUsd={data.cache.estimatedSavingsUsd}
                  windowLabel={data.window}
                />
                <ModelPerformanceTable data={data} />
                <ActiveRunsAndSandboxesPanel data={data} />
              </>
            )}

            {section === "plugins" && (
              <div className="space-y-6">
                <AdminAdoptionAnalyticsPanel windowRange={windowRange} />
                <PluginsAndTeamsPanel data={data} />
              </div>
            )}

            {section === "sandboxes" && (
              <>
                <AdminSandboxAnalyticsPanel windowRange={windowRange} />
                <ActiveRunsAndSandboxesPanel data={data} />
                <McpAndFailuresPanel data={data} />
              </>
            )}

            {section === "ops" && (
              <>
                <AdminSecurityAuditPanel />
                <AdminWorkflowSection windowParam={data.window} />
                <IntegrationsAndPipelinePanel data={data} />
                <CompactionSecretsBillingPanel data={data} />
              </>
            )}
          </>
        )
      )}
    </div>
  );
}
