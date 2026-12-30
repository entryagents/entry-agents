"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CalendarDays,
  CheckCircle2,
  Clock,
  Cpu,
  DollarSign,
  Download,
  Loader2,
  Plug,
  RefreshCw,
  Route,
  ShieldAlert,
  TrendingUp,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import {
  GatewayCacheHitChart,
  GatewayDailyTrafficChart,
  GatewayEstimateAmount,
  GatewayLatencyChart,
  GatewayStatusChart,
} from "./gateway-dashboard-charts";
import type {
  CacheModelRow,
  HealthResponse,
  MetricsResponse,
  ModelInfo,
  RouteInfo,
} from "./gateway-dashboard-types";
import {
  formatLatency,
  formatNumber,
  presentGatewayEstimate,
  worstBreakerState,
} from "./gateway-dashboard-types";

export function GatewayDashboard() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [metrics, setMetrics] = useState<MetricsResponse | null>(null);
  const [models, setModels] = useState<ModelInfo[] | null>(null);
  const [routeData, setRoutes] = useState<RouteInfo[] | null>(null);
  const routes = useMemo(() => routeData ?? [], [routeData]);
  const endpointUpdatedRef = useRef<Record<string, number>>({});
  const [failedEndpoints, setFailedEndpoints] = useState<string[]>([]);
  const [status, setStatus] = useState<
    | "disconnected"
    | "connecting"
    | "connected"
    | "reconnecting"
    | "stale"
    | "error"
  >("connecting");
  const [statusText, setStatusText] = useState("Connecting");
  const [staleMessage, setStaleMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastGoodTime, setLastGoodTime] = useState<Date | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const consecutiveFailuresRef = useRef(0);
  const fetchInFlightRef = useRef(false);
  const lastGoodUpdateRef = useRef<number>(0);
  const intervalRef = useRef<NodeJS.Timeout | null>(null);

  const fetchData = useCallback(async () => {
    if (fetchInFlightRef.current) return;
    fetchInFlightRef.current = true;
    setIsRefreshing(true);

    try {
      // A stalled endpoint must not hold every other observation or keep
      // the refresh lock occupied forever (including a stalled proxy/DB).
      const signal = AbortSignal.timeout(8000);
      const results = await Promise.allSettled([
        fetch("/api/settings/gateway-metrics?path=/health", {
          cache: "no-store",
          signal,
        }).then(async (response) => {
          if (!response.ok) throw new Error("Unavailable");
          return response.json();
        }),
        fetch("/api/settings/gateway-metrics?path=/metrics&daily=global", {
          cache: "no-store",
          signal,
        }).then(async (response) => {
          if (!response.ok) throw new Error("Unavailable");
          return response.json();
        }),
        fetch("/api/settings/gateway-metrics?path=/v1/models", {
          cache: "no-store",
          signal,
        }).then(async (response) => {
          if (!response.ok) throw new Error("Unavailable");
          return response.json();
        }),
        fetch("/api/settings/gateway-metrics?path=/v1/debug/routes", {
          cache: "no-store",
          signal,
        }).then(async (response) => {
          if (!response.ok) throw new Error("Unavailable");
          return response.json();
        }),
      ]);

      const [healthRes, metricsRes, modelsRes, routesRes] = results;

      let healthData: HealthResponse | null = null;
      let metricsData: MetricsResponse | null = null;
      let modelsData: { data: ModelInfo[] } | null = null;
      let routesData: { routes: RouteInfo[] } | null = null;

      const failedEndpoints: string[] = [];

      if (
        healthRes.status === "fulfilled" &&
        typeof healthRes.value?.activeRequests === "number"
      ) {
        healthData = healthRes.value;
      } else {
        failedEndpoints.push("health");
      }

      if (
        metricsRes.status === "fulfilled" &&
        typeof metricsRes.value?.global?.requests === "number"
      ) {
        metricsData = metricsRes.value;
      } else {
        failedEndpoints.push("metrics");
      }

      if (
        modelsRes.status === "fulfilled" &&
        Array.isArray(modelsRes.value?.data)
      ) {
        modelsData = modelsRes.value;
      } else {
        failedEndpoints.push("models");
      }

      if (
        routesRes.status === "fulfilled" &&
        Array.isArray(routesRes.value?.routes)
      ) {
        routesData = routesRes.value;
      } else {
        failedEndpoints.push("routes");
      }

      const updated = Date.now();
      for (const name of ["health", "metrics", "models", "routes"]) {
        if (!failedEndpoints.includes(name))
          endpointUpdatedRef.current[name] = updated;
      }
      setFailedEndpoints(failedEndpoints);
      const failedMessage = failedEndpoints
        .map((name) => {
          const previous = endpointUpdatedRef.current[name];
          return previous
            ? `${name}: stale (last received ${new Date(previous).toLocaleTimeString()})`
            : `${name}: unavailable`;
        })
        .join(" · ");
      if (failedEndpoints.length === 4) {
        consecutiveFailuresRef.current += 1;
        if (lastGoodUpdateRef.current > 0) {
          setStatus(
            consecutiveFailuresRef.current >= 3 ? "error" : "reconnecting",
          );
          setStatusText(
            consecutiveFailuresRef.current >= 3
              ? "Disconnected — retrying"
              : "Reconnecting",
          );
          setStaleMessage(failedMessage);
        } else {
          setStatus("error");
          setStatusText("Error");
          setErrorMessage(
            "All gateway endpoints failed to respond. Check GATEWAY_BASE_URL and credentials.",
          );
        }
        return;
      }

      if (healthData) setHealth(healthData);
      if (metricsData) setMetrics(metricsData);
      if (modelsData?.data) setModels(modelsData.data);
      if (routesData?.routes) setRoutes(routesData.routes);

      consecutiveFailuresRef.current = 0;
      lastGoodUpdateRef.current = Date.now();
      setLastGoodTime(new Date());
      setStatus("connected");
      setStatusText("Connected");
      setErrorMessage(null);

      if (
        failedEndpoints.length > 0 ||
        metricsData?.metricsSource === "database-snapshot"
      ) {
        setStatus("stale");
        setStatusText("Partial update");
        setStaleMessage(failedMessage || null);
      } else {
        setStaleMessage(null);
      }
    } catch (err) {
      consecutiveFailuresRef.current += 1;
      const msg = err instanceof Error ? err.message : "Network error";
      if (lastGoodUpdateRef.current > 0) {
        setStatus("reconnecting");
        setStatusText("Reconnecting");
        setStaleMessage(`Connection interrupted (${msg}) — showing last data`);
      } else {
        setStatus("error");
        setStatusText("Error");
        setErrorMessage(msg);
      }
    } finally {
      fetchInFlightRef.current = false;
      setIsRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void fetchData();

    intervalRef.current = setInterval(() => {
      void fetchData();
    }, 5000);

    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, [fetchData]);

  useEffect(() => {
    const checkStale = setInterval(() => {
      if (
        lastGoodUpdateRef.current > 0 &&
        Date.now() - lastGoodUpdateRef.current > 15000
      ) {
        setStatus("stale");
        setStatusText("Stale — retrying");
      }
    }, 3000);

    return () => clearInterval(checkStale);
  }, []);

  const databaseSnapshot = metrics?.metricsSource === "database-snapshot";
  const hasBreakerData = Boolean(
    health?.circuitBreakers || (!databaseSnapshot && metrics?.circuitBreakers),
  );
  const g = metrics?.global;
  const requests = g?.requests || 0;
  const upstreamErrors = g?.upstreamErrors || 0;
  const tokensTotal = g?.tokens?.total || 0;
  const cacheRead = g?.tokens?.cacheRead || 0;
  const cacheWrite = g?.tokens?.cacheWrite || 0;
  const spendEstimate = g ? presentGatewayEstimate(g) : undefined;
  const activeRequests =
    (!failedEndpoints.includes("metrics")
      ? metrics?.activeRequests
      : undefined) ??
    health?.activeRequests ??
    metrics?.activeRequests;
  const activeStreams =
    (!failedEndpoints.includes("metrics")
      ? metrics?.activeStreams
      : undefined) ??
    health?.activeStreams ??
    metrics?.activeStreams;
  const latency = g?.latency?.count ? g.latency : undefined;
  const ttft = g?.ttft?.count ? g.ttft : undefined;
  const statusBreakdown = g?.statusBreakdown || {};
  const errorRate = requests > 0 ? (upstreamErrors / requests) * 100 : 0;

  const providerModels = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const r of routes) {
      const provider = r.provider || r.upstreamApiKeyEnv || "unknown";
      let set = map.get(provider);
      if (!set) {
        set = new Set<string>();
        map.set(provider, set);
      }
      set.add(r.id);
    }
    return map;
  }, [routes]);

  const cbStates = useMemo(() => {
    const states: Record<
      string,
      { state: string; failures?: number; openedAt?: number; identity?: string }
    > = {};
    if (metrics?.circuitBreakers) {
      for (const [k, v] of Object.entries(metrics.circuitBreakers)) {
        states[k] = typeof v === "string" ? { state: v } : v;
      }
    }
    if (health?.circuitBreakers) {
      for (const [k, v] of Object.entries(health.circuitBreakers)) {
        if (
          !states[k] ||
          (!failedEndpoints.includes("health") &&
            (failedEndpoints.includes("metrics") || databaseSnapshot))
        )
          states[k] = { ...states[k], state: v };
      }
    }
    return states;
  }, [
    metrics?.circuitBreakers,
    health?.circuitBreakers,
    failedEndpoints,
    databaseSnapshot,
  ]);

  const cacheRows = useMemo<CacheModelRow[]>(() => {
    const byModelCache = metrics?.byModel || {};
    return Object.keys(byModelCache)
      .map((name) => {
        const t = byModelCache[name].tokens || {
          input: 0,
          cacheRead: 0,
          cacheWrite: 0,
        };
        const input = t.input || 0;
        const read = t.cacheRead || 0;
        const write = t.cacheWrite || 0;
        const denom = input + read + write;
        const pct =
          typeof t.cacheHitRate === "number"
            ? t.cacheHitRate * 100
            : denom > 0
              ? (read / denom) * 100
              : 0;
        const shortName = name.length > 26 ? `${name.slice(0, 24)}…` : name;
        return { name, shortName, input, cacheRead: read, denom, pct };
      })
      .filter((r) => r.denom > 0)
      .sort((a, b) => b.pct - a.pct || b.denom - a.denom);
  }, [metrics?.byModel]);

  const totalCacheDenom = useMemo(
    () => cacheRows.reduce((acc, r) => acc + r.denom, 0),
    [cacheRows],
  );
  const totalCacheRead = useMemo(
    () => cacheRows.reduce((acc, r) => acc + r.cacheRead, 0),
    [cacheRows],
  );
  const avgCachePct =
    totalCacheDenom > 0 ? (totalCacheRead / totalCacheDenom) * 100 : 0;

  const dailyRows = useMemo(() => {
    if (!Array.isArray(metrics?.daily)) return [];
    return metrics.daily
      .filter((r) => r.scope === "global")
      .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
      .slice(-14)
      .toReversed();
  }, [metrics?.daily]);

  const unavailable =
    isRefreshing && !lastGoodTime ? "Loading…" : "Unavailable";
  const displayCount = (value: number | undefined) =>
    value === undefined ? "—" : formatNumber(value);
  const statCards = [
    {
      label: "Upstream attempts",
      value: g ? formatNumber(requests) : "—",
      sublabel: `${displayCount(activeRequests)} in-flight · ${displayCount(activeStreams)} streams`,
      icon: Activity,
      isError: false,
    },
    {
      label: "Avg latency",
      value: latency ? formatLatency(latency.avg ?? latency.p50) : "—",
      sublabel: latency
        ? `p50 ${formatLatency(latency.p50)} · p95 ${formatLatency(latency.p95)}`
        : g
          ? "No records yet"
          : unavailable,
      icon: Clock,
      isError: false,
    },
    {
      label: "Upstream errors",
      value: g ? formatNumber(upstreamErrors) : "—",
      sublabel:
        g && requests > 0
          ? `${errorRate.toFixed(1)}% of attempts`
          : g
            ? "No attempts yet"
            : unavailable,
      icon: AlertTriangle,
      isError: upstreamErrors > 0,
    },
    {
      label: "Total tokens",
      value: g ? formatNumber(tokensTotal) : "—",
      sublabel: g
        ? `${formatNumber(cacheRead)} read · ${formatNumber(cacheWrite)} write`
        : unavailable,
      icon: TrendingUp,
      isError: false,
    },
    {
      label: "Est. spend",
      value: spendEstimate?.value ?? "—",
      sublabel: spendEstimate?.label ?? unavailable,
      detail: spendEstimate?.detail,
      icon: DollarSign,
      isError: false,
    },
  ];

  const providerNames = Object.keys(metrics?.byProvider || {});
  const breakerEntries = Object.entries(cbStates);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-medium tracking-tight text-foreground">
            Gateway telemetry
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Per-provider traffic, circuit breakers, latency percentiles, and
            model routing
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isRefreshing ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" strokeWidth={1.5} />
              Updating
            </span>
          ) : lastGoodTime ? (
            <span className="font-mono text-xs tabular-nums text-muted-foreground">
              Last response {lastGoodTime.toLocaleTimeString()}
            </span>
          ) : null}

          <div className="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground">
            <span
              className={cn(
                "size-2 rounded-full",
                status === "connected" && "bg-emerald-500",
                (status === "reconnecting" || status === "stale") &&
                  "bg-amber-500",
                status === "error" && "bg-destructive",
                (status === "disconnected" || status === "connecting") &&
                  "bg-muted-foreground",
              )}
            />
            <span>{statusText}</span>
          </div>

          {dailyRows.length > 0 ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const header = [
                  "day",
                  "requests",
                  "requests_2xx",
                  "requests_4xx",
                  "requests_5xx",
                  "upstream_errors",
                  "fallbacks",
                  "input_tokens",
                  "output_tokens",
                  "cache_read_tokens",
                  "cache_write_tokens",
                  "estimated_spend_usd",
                  "estimate_coverage",
                ];
                const csvRows = [
                  header.join(","),
                  ...dailyRows.map((r) => {
                    const estimate = presentGatewayEstimate(r);
                    return [
                      r.day,
                      r.requests,
                      r.requests2xx,
                      r.requests4xx,
                      r.requests5xx,
                      r.upstreamErrors,
                      r.fallbacks,
                      r.tokens.input,
                      r.tokens.output,
                      r.tokens.cacheRead,
                      r.tokens.cacheWrite,
                      estimate.amount ?? "",
                      estimate.label,
                    ].join(",");
                  }),
                ];
                const blob = new Blob([csvRows.join("\n")], {
                  type: "text/csv;charset=utf-8",
                });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `entry-gateway-daily-${new Date().toISOString().slice(0, 10)}.csv`;
                a.click();
                URL.revokeObjectURL(url);
              }}
              className="h-8 gap-1.5 text-xs"
            >
              <Download className="size-3.5" strokeWidth={1.5} />
              Export CSV
            </Button>
          ) : null}

          <Button
            variant="outline"
            size="sm"
            onClick={() => void fetchData()}
            disabled={isRefreshing}
            className="h-8 gap-1.5 text-xs"
          >
            <RefreshCw
              className={cn("size-3.5", isRefreshing && "animate-spin")}
              strokeWidth={1.5}
            />
            Refresh
          </Button>
        </div>
      </div>

      {/* Banners */}
      {databaseSnapshot && (
        <p role="status" className="text-xs text-muted-foreground">
          Database aggregate: historical totals only. Live gateway metrics
          unavailable.
        </p>
      )}
      {staleMessage && (
        <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-4 py-3 text-xs text-amber-700 dark:text-amber-400">
          <Clock className="size-4 shrink-0" strokeWidth={1.5} />
          <span>{staleMessage}</span>
        </div>
      )}

      {errorMessage && (
        <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-xs text-destructive">
          <AlertTriangle className="size-4 shrink-0" strokeWidth={1.5} />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
        {statCards.map((c) => (
          <div
            key={c.label}
            className={cn(
              "rounded-xl border border-border bg-card p-4",
              c.isError && "border-destructive/40",
            )}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-medium text-muted-foreground">
                  {c.label}
                </p>
                <p
                  className={cn(
                    "mt-2 font-mono text-xl font-medium tracking-tight tabular-nums text-foreground",
                    c.isError && "text-destructive",
                  )}
                >
                  {c.value}
                </p>
                <p
                  title={c.detail}
                  className="mt-1 truncate font-mono text-xs tabular-nums text-muted-foreground"
                >
                  {c.sublabel}
                </p>
              </div>
              <c.icon
                className={cn(
                  "size-4 shrink-0 text-muted-foreground",
                  c.isError && "text-destructive",
                )}
                strokeWidth={1.5}
              />
            </div>
          </div>
        ))}
      </div>

      {/* Organized Tabbed Sections */}
      <Tabs defaultValue="traffic" className="space-y-4">
        <TabsList className="h-auto w-full flex-wrap justify-start gap-1 rounded-lg border border-border/80 bg-muted/25 p-1">
          <TabsTrigger value="traffic" className="text-xs">
            Traffic &amp; history
          </TabsTrigger>
          <TabsTrigger value="providers" className="text-xs">
            Providers &amp; breakers (
            {metrics ? formatNumber(providerNames.length) : "—"})
          </TabsTrigger>
          <TabsTrigger value="cache" className="text-xs">
            Cache &amp; latency
          </TabsTrigger>
          <TabsTrigger value="routes" className="text-xs">
            Routes &amp; models ({routeData ? formatNumber(routes.length) : "—"}
            )
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: Traffic & History */}
        <TabsContent value="traffic" className="space-y-4">
          {metrics ? (
            <GatewayDailyTrafficChart dailyRows={dailyRows} />
          ) : (
            <p className="text-sm text-muted-foreground">
              Traffic metrics {unavailable.toLowerCase()}
            </p>
          )}

          {metrics && (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <GatewayLatencyChart latency={latency} ttft={ttft} />
              <GatewayStatusChart statusBreakdown={statusBreakdown} />
            </div>
          )}

          {Array.isArray(metrics?.daily) && (
            <div className="overflow-hidden rounded-xl border border-border bg-card">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
                <div className="flex items-center gap-2">
                  <CalendarDays
                    className="size-4 text-muted-foreground"
                    strokeWidth={1.5}
                  />
                  <h3 className="text-sm font-medium text-foreground">
                    Daily history table (WAT)
                  </h3>
                </div>
                <span className="font-mono text-xs tabular-nums text-muted-foreground">
                  {formatNumber(dailyRows.length)} day
                  {dailyRows.length === 1 ? "" : "s"}
                </span>
              </div>

              <div className="overflow-x-auto">
                {dailyRows.length === 0 ? (
                  <div className="p-6 text-center text-xs text-muted-foreground">
                    No history recorded yet
                  </div>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow className="border-border hover:bg-transparent">
                        <TableHead className="text-xs font-medium text-muted-foreground">
                          Day (WAT)
                        </TableHead>
                        <TableHead className="text-right text-xs font-medium text-muted-foreground">
                          Requests
                        </TableHead>
                        <TableHead className="text-right text-xs font-medium text-muted-foreground">
                          2xx
                        </TableHead>
                        <TableHead className="text-right text-xs font-medium text-muted-foreground">
                          4xx
                        </TableHead>
                        <TableHead className="text-right text-xs font-medium text-muted-foreground">
                          5xx
                        </TableHead>
                        <TableHead className="text-right text-xs font-medium text-muted-foreground">
                          Errors
                        </TableHead>
                        <TableHead className="text-right text-xs font-medium text-muted-foreground">
                          Est. spend
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {dailyRows.map((r) => (
                        <TableRow
                          key={r.day}
                          className="border-border hover:bg-muted/30"
                        >
                          <TableCell className="font-mono text-xs tabular-nums text-foreground">
                            {r.day}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums text-foreground">
                            {formatNumber(r.requests || 0)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums text-emerald-600 dark:text-emerald-400">
                            {formatNumber(r.requests2xx || 0)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums text-amber-600 dark:text-amber-400">
                            {formatNumber(r.requests4xx || 0)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums text-destructive">
                            {formatNumber(r.requests5xx || 0)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                            {formatNumber(r.upstreamErrors || 0)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs font-medium tabular-nums text-foreground">
                            <GatewayEstimateAmount
                              estimate={presentGatewayEstimate(r)}
                            />
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </div>
            </div>
          )}
        </TabsContent>

        {/* Tab 2: Providers & Breakers */}
        <TabsContent value="providers" className="space-y-4">
          <div className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex items-center justify-between border-b border-border px-4 py-3">
              <div className="flex items-center gap-2">
                <Plug
                  className="size-4 text-muted-foreground"
                  strokeWidth={1.5}
                />
                <h3 className="text-sm font-medium text-foreground">
                  Per-provider breakdown
                </h3>
              </div>
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {metrics
                  ? formatNumber(
                      metrics.providers?.length ?? providerNames.length,
                    )
                  : "—"}{" "}
                providers
              </span>
            </div>

            <div className="overflow-x-auto">
              {providerNames.length === 0 ? (
                <div className="p-6 text-center text-xs text-muted-foreground">
                  {metrics
                    ? "No provider data yet"
                    : `Provider metrics ${unavailable.toLowerCase()}`}
                </div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow className="border-border hover:bg-transparent">
                      <TableHead className="text-xs font-medium text-muted-foreground">
                        Provider
                      </TableHead>
                      <TableHead className="text-right text-xs font-medium text-muted-foreground">
                        Attempts
                      </TableHead>
                      <TableHead className="text-right text-xs font-medium text-muted-foreground">
                        2xx
                      </TableHead>
                      <TableHead className="text-right text-xs font-medium text-muted-foreground">
                        4xx
                      </TableHead>
                      <TableHead className="text-right text-xs font-medium text-muted-foreground">
                        5xx
                      </TableHead>
                      <TableHead className="text-right text-xs font-medium text-muted-foreground">
                        Tokens in
                      </TableHead>
                      <TableHead className="text-right text-xs font-medium text-muted-foreground">
                        Tokens out
                      </TableHead>
                      <TableHead className="text-right text-xs font-medium text-muted-foreground">
                        Est. spend
                      </TableHead>
                      <TableHead className="text-right text-xs font-medium text-muted-foreground">
                        p50
                      </TableHead>
                      <TableHead className="text-right text-xs font-medium text-muted-foreground">
                        Upstream err
                      </TableHead>
                      <TableHead className="text-xs font-medium text-muted-foreground">
                        Breaker
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {providerNames.map((name) => {
                      const p = metrics?.byProvider[name];
                      if (!p) return null;
                      const provModels =
                        providerModels.get(name) || new Set<string>();

                      const matchingKeys = Object.keys(cbStates).filter(
                        (k) =>
                          (k.startsWith("model:") &&
                            provModels.has(k.slice("model:".length))) ||
                          k.startsWith(`${name}:`),
                      );

                      const worst =
                        matchingKeys.length ||
                        (hasBreakerData &&
                          !failedEndpoints.includes("health") &&
                          !failedEndpoints.includes("metrics") &&
                          !databaseSnapshot)
                          ? worstBreakerState(
                              matchingKeys.map(
                                (k) => cbStates[k]?.state || "closed",
                              ),
                            )
                          : "unknown";
                      const isStaleOpen =
                        worst === "open" &&
                        matchingKeys.some((k) => {
                          const openedAt = cbStates[k]?.openedAt || 0;
                          return openedAt > 0 && Date.now() - openedAt > 30000;
                        });

                      const attempts = p.requests || 0;
                      const errors = p.upstreamErrors || 0;
                      const errPct =
                        attempts > 0 ? (errors / attempts) * 100 : 0;

                      return (
                        <TableRow
                          key={name}
                          className="border-border hover:bg-muted/30"
                        >
                          <TableCell className="text-xs font-medium text-foreground">
                            {name}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {formatNumber(attempts)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums text-emerald-600 dark:text-emerald-400">
                            {formatNumber(p.requests2xx || 0)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums text-amber-600 dark:text-amber-400">
                            {formatNumber(p.requests4xx || 0)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums text-destructive">
                            {formatNumber(p.requests5xx || 0)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {formatNumber(p.tokens?.input || 0)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {formatNumber(p.tokens?.output || 0)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs font-medium tabular-nums text-foreground">
                            <GatewayEstimateAmount
                              estimate={presentGatewayEstimate(p)}
                            />
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {p.latency?.count
                              ? formatLatency(p.latency.p50)
                              : "—"}
                          </TableCell>
                          <TableCell
                            className={cn(
                              "text-right font-mono text-xs tabular-nums",
                              errPct >= 5 && "font-medium text-destructive",
                            )}
                          >
                            {formatNumber(errors)}
                            {attempts > 0 && (
                              <span className="ml-1 text-muted-foreground">
                                ({errPct.toFixed(1)}%)
                              </span>
                            )}
                          </TableCell>
                          <TableCell className="text-xs">
                            <div className="flex items-center gap-1.5">
                              <span
                                className={cn(
                                  "size-2 rounded-full",
                                  worst === "open" && "bg-destructive",
                                  worst === "half_open" && "bg-amber-500",
                                  worst === "closed" && "bg-emerald-500",
                                )}
                              />
                              <span
                                className={cn(
                                  "font-mono text-xs capitalize",
                                  worst === "open" && "text-destructive",
                                  worst === "half_open" &&
                                    "text-amber-600 dark:text-amber-400",
                                  worst === "closed" &&
                                    "text-emerald-600 dark:text-emerald-400",
                                )}
                              >
                                {worst}
                              </span>
                              {isStaleOpen && (
                                <span className="text-muted-foreground">
                                  (cooldown elapsed)
                                </span>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              )}
            </div>
          </div>

          <div className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex items-center justify-between border-b border-border px-4 py-3">
              <div className="flex items-center gap-2">
                <ShieldAlert
                  className="size-4 text-muted-foreground"
                  strokeWidth={1.5}
                />
                <h3 className="text-sm font-medium text-foreground">
                  Circuit breakers
                </h3>
              </div>
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {hasBreakerData ? formatNumber(breakerEntries.length) : "—"}{" "}
                breakers
              </span>
            </div>

            <div className="p-4">
              {!hasBreakerData ? (
                <p className="text-xs text-muted-foreground">
                  Circuit breaker status {unavailable.toLowerCase()}
                </p>
              ) : breakerEntries.length === 0 ? (
                <div className="flex items-center gap-2 text-xs text-emerald-600 dark:text-emerald-400">
                  <CheckCircle2 className="size-4" strokeWidth={1.5} />
                  <span>
                    {databaseSnapshot ||
                    failedEndpoints.includes("health") ||
                    failedEndpoints.includes("metrics")
                      ? "No open circuits in available data"
                      : "All circuits closed and healthy"}
                  </span>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4">
                  {breakerEntries.map(([key, cb]) => {
                    const state = cb?.state || "closed";
                    const staleOpen =
                      state === "open" &&
                      cb?.openedAt &&
                      Date.now() - cb.openedAt > 30000;
                    const legacy = cb?.identity === "legacy" ? " · legacy" : "";

                    return (
                      <div
                        key={key}
                        className="flex items-center justify-between rounded-lg border border-border bg-muted/25 px-3 py-2 text-xs"
                        title={
                          staleOpen
                            ? "Cooldown elapsed — probes again on next request"
                            : `Failures: ${cb?.failures ?? 0}`
                        }
                      >
                        <span className="mr-2 truncate font-mono text-muted-foreground">
                          {key}
                          {legacy}
                        </span>
                        <span
                          className={cn(
                            "shrink-0 font-mono font-medium",
                            state === "closed" &&
                              "text-emerald-600 dark:text-emerald-400",
                            state === "half_open" &&
                              "text-amber-600 dark:text-amber-400",
                            state === "open" && "text-destructive",
                          )}
                        >
                          {state}
                          {staleOpen && " *"}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="border-t border-border px-4 py-3 text-xs leading-relaxed text-muted-foreground">
              * Cooldown elapsed — the breaker probes again on the next request.
            </div>
          </div>
        </TabsContent>

        {/* Tab 3: Cache & Latency */}
        <TabsContent value="cache" className="space-y-4">
          {metrics ? (
            <>
              <GatewayCacheHitChart
                cacheRows={cacheRows}
                avgCachePct={avgCachePct}
                totalCacheRead={totalCacheRead}
                totalCacheDenom={totalCacheDenom}
              />
              <GatewayLatencyChart latency={latency} ttft={ttft} />
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              Cache metrics {unavailable.toLowerCase()}
            </p>
          )}
        </TabsContent>

        {/* Tab 4: Routes & Models */}
        <TabsContent value="routes" className="space-y-4">
          <div className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex items-center justify-between border-b border-border px-4 py-3">
              <div className="flex items-center gap-2">
                <Route
                  className="size-4 text-muted-foreground"
                  strokeWidth={1.5}
                />
                <h3 className="text-sm font-medium text-foreground">
                  Model routes
                </h3>
              </div>
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {routeData ? formatNumber(routes.length) : "—"} route
                {routes.length === 1 ? "" : "s"}
              </span>
            </div>

            <div className="overflow-x-auto">
              {routes.length === 0 ? (
                <div className="p-6 text-center text-xs text-muted-foreground">
                  {routeData
                    ? "No routes configured"
                    : `Routes ${unavailable.toLowerCase()}`}
                </div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow className="border-border hover:bg-transparent">
                      <TableHead className="text-xs font-medium text-muted-foreground">
                        Route ID
                      </TableHead>
                      <TableHead className="text-xs font-medium text-muted-foreground">
                        Protocol
                      </TableHead>
                      <TableHead className="text-xs font-medium text-muted-foreground">
                        Provider
                      </TableHead>
                      <TableHead className="text-right text-xs font-medium text-muted-foreground">
                        Priority
                      </TableHead>
                      <TableHead className="text-xs font-medium text-muted-foreground">
                        Status
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {routes.map((route) => (
                      <TableRow
                        key={route.id}
                        className="border-border hover:bg-muted/30"
                      >
                        <TableCell className="font-mono text-xs font-medium text-foreground">
                          {route.id}
                        </TableCell>
                        <TableCell>
                          <span className="inline-block rounded border border-border bg-muted/40 px-2 py-0.5 font-mono text-xs text-foreground">
                            {route.protocol}
                          </span>
                        </TableCell>
                        <TableCell className="font-mono text-xs text-muted-foreground">
                          {route.provider || "—"}
                        </TableCell>
                        <TableCell className="text-right font-mono text-xs tabular-nums">
                          {route.priority ?? "—"}
                        </TableCell>
                        <TableCell className="text-xs">
                          <span className="inline-flex items-center gap-1.5">
                            <span
                              className={cn(
                                "size-2 rounded-full",
                                route.enabled
                                  ? "bg-emerald-500"
                                  : "bg-muted-foreground",
                              )}
                            />
                            <span
                              className={cn(
                                route.enabled
                                  ? "font-medium text-foreground"
                                  : "text-muted-foreground",
                              )}
                            >
                              {route.enabled ? "Enabled" : "Disabled"}
                            </span>
                          </span>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </div>
          </div>

          <div className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex items-center justify-between border-b border-border px-4 py-3">
              <div className="flex items-center gap-2">
                <Cpu
                  className="size-4 text-muted-foreground"
                  strokeWidth={1.5}
                />
                <h3 className="text-sm font-medium text-foreground">
                  Available models
                </h3>
              </div>
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {models ? formatNumber(models.length) : "—"} model
                {models?.length === 1 ? "" : "s"}
              </span>
            </div>

            <div className="p-4">
              {!models?.length ? (
                <div className="py-4 text-center text-xs text-muted-foreground">
                  {models
                    ? "No models available"
                    : `Models ${unavailable.toLowerCase()}`}
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {models.map((m) => (
                    <div
                      key={m.id}
                      className="flex items-center justify-between rounded-lg border border-border bg-muted/25 px-3 py-2.5 text-xs"
                    >
                      <div className="min-w-0 pr-2">
                        <p className="truncate font-mono font-medium text-foreground">
                          {m.id}
                        </p>
                        <p className="mt-0.5 truncate text-xs text-muted-foreground">
                          {m.protocols?.join(", ") || "openai-chat"}
                        </p>
                      </div>
                      <span className="shrink-0 rounded border border-border px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                        {m.owned_by || "gateway"}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}
