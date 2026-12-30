import {
  parseGatewayCostCoverage,
  type GatewayCostCoverage,
} from "@/lib/gateway/cost-coverage";

export interface HealthResponse {
  ok: boolean;
  status: string;
  uptime: number;
  routes: number;
  routedModels: string[];
  providers: string[];
  circuitBreakers: Record<string, string>;
  activeRequests: number;
  activeStreams: number;
  version?: string;
  gitCommit?: string | null;
}

export interface LatencyStats {
  p50: number;
  p95: number;
  p99: number;
  min: number;
  max: number;
  avg?: number;
  count: number;
}

export interface MetricsBucket {
  requests: number;
  requests2xx: number;
  requests4xx: number;
  requests5xx: number;
  upstreamErrors: number;
  fallbacks: number;
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning?: number;
    total: number;
    cacheHitRate?: number;
  };
  estimatedSpend: number | null;
  costCoverage?: GatewayCostCoverage;
  estimatedCacheSavingsUsd?: number;
  latency: LatencyStats;
  ttft: LatencyStats;
  statusBreakdown: Record<string, number>;
}

export interface CircuitBreakerDetail {
  state: string;
  failures: number;
  openedAt: number;
  identity?: string;
}

export interface DailyMetricsRow {
  day: string;
  scope: string;
  name: string;
  requests: number;
  requests2xx: number;
  requests4xx: number;
  requests5xx: number;
  upstreamErrors: number;
  fallbacks: number;
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning?: number;
  };
  estimatedSpend: number | null;
  costCoverage?: GatewayCostCoverage;
}

export interface MetricsResponse {
  /** Historical database aggregate has no live process counters. */
  metricsSource?: "database-snapshot";
  uptime?: number;
  activeRequests?: number;
  activeStreams?: number;
  global: MetricsBucket;
  byProvider: Record<string, MetricsBucket>;
  byModel: Record<string, MetricsBucket>;
  circuitBreakers?: Record<string, CircuitBreakerDetail>;
  providers: string[];
  modelCount: number;
  providerCount: number;
  daily?: DailyMetricsRow[] | null;
  metricsBackend?: string;
  definitions?: {
    upstreamTimeoutMs?: string;
    [key: string]: string | undefined;
  };
}

export interface ModelInfo {
  id: string;
  object?: string;
  name?: string;
  owned_by: string;
  protocols: string[];
}

export interface RouteInfo {
  id: string;
  protocol: string;
  provider?: string;
  upstreamBaseURL?: string;
  upstreamModel?: string;
  upstreamApiKeyEnv?: string;
  priority: number;
  enabled: boolean;
  source?: string;
}

export interface CacheModelRow {
  name: string;
  shortName: string;
  input: number;
  cacheRead: number;
  denom: number;
  pct: number;
}

export function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return "0";
  return Math.round(n).toLocaleString("en-US");
}

export function formatLatency(ms: number): string {
  if (ms == null || Number.isNaN(ms)) return "—";
  if (ms < 1) return `${Math.round(ms * 1000).toLocaleString("en-US")}μs`;
  if (ms < 1000) return `${Math.round(ms).toLocaleString("en-US")}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export function formatMoney(n: number): string {
  if (n == null || Number.isNaN(n)) return "$0.00";
  if (n >= 100) {
    return `$${n.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  }
  if (n > 0 && n < 0.0001) return "<$0.0001";
  if (n < 0.01 && n > 0) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

export interface GatewayEstimatePresentation {
  amount: number | null;
  value: string;
  status: "complete" | "partial" | "unknown" | "unavailable" | "empty";
  label: string;
  detail: string;
}

export function presentGatewayEstimate(row: {
  requests: number;
  estimatedSpend: number | null;
  costCoverage?: GatewayCostCoverage;
}): GatewayEstimatePresentation {
  const coverage = parseGatewayCostCoverage(row.requests, row.costCoverage);
  const reported = row.estimatedSpend;
  const valid =
    typeof reported === "number" && Number.isFinite(reported) && reported >= 0;
  const empty = valid && reported === 0 && row.requests === 0;
  const complete =
    row.requests > 0 &&
    coverage !== undefined &&
    coverage.completeEstimate === row.requests &&
    coverage.partialLowerBound === 0 &&
    coverage.unknown === 0;
  const status = !valid
    ? "unavailable"
    : empty
      ? "empty"
      : complete
        ? "complete"
        : coverage && coverage.completeEstimate + coverage.partialLowerBound > 0
          ? "partial"
          : "unknown";
  const amount = valid && (reported > 0 || empty || complete) ? reported : null;
  const label =
    status === "empty"
      ? "No attempts yet"
      : status === "complete"
        ? "All attempts priced"
        : status === "partial"
          ? "Incomplete coverage"
          : status === "unavailable"
            ? "Estimate unavailable"
            : coverage
              ? "Coverage unknown"
              : "Coverage unavailable";
  const detail = coverage
    ? `${label}. ${formatNumber(coverage.completeEstimate)} complete, ${formatNumber(coverage.partialLowerBound)} partial, ${formatNumber(coverage.unknown)} unknown attempts. Recorded estimate, not a provider invoice.`
    : `${label}. Recorded estimate, not a provider invoice.`;
  return {
    amount,
    value: amount === null ? "—" : formatMoney(amount),
    status,
    label,
    detail,
  };
}

export function worstBreakerState(states: string[]): string {
  if (states.includes("open")) return "open";
  if (states.includes("half_open")) return "half_open";
  if (states.includes("closed")) return "closed";
  return "closed";
}
