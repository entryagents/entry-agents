import postgres from "postgres";
import { databaseGatewayCostCoverage } from "./cost-coverage";

interface LatencyPercentiles {
  p50: number;
  p95: number;
  p99: number;
  min: number;
  max: number;
  avg?: number;
  count: number;
}

function percentiles(samples: number[]): LatencyPercentiles {
  if (!samples || !samples.length) {
    return { p50: 0, p95: 0, p99: 0, min: 0, max: 0, count: 0, avg: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  const rank = (p: number) =>
    sorted[Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1))];
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    p50: rank(50),
    p95: rank(95),
    p99: rank(99),
    min: sorted[0],
    max: sorted[n - 1],
    count: n,
    avg: Math.round(sum / n),
  };
}

interface DbBucketRow {
  scope: string;
  name: string;
  requests: string | number;
  requests_2xx: string | number;
  requests_4xx: string | number;
  requests_5xx: string | number;
  upstream_errors: string | number;
  fallbacks: string | number;
  tokens_input: string | number;
  tokens_output: string | number;
  tokens_cache_read: string | number;
  tokens_cache_write: string | number;
  tokens_reasoning: string | number;
  estimated_spend: number;
  cost_priced_requests?: string | number;
  cost_partial_requests?: string | number;
  status_breakdown: Record<string, number>;
  lat?: number[];
  ttft?: number[];
}

function readEstimatedSpend(value: unknown): number | null {
  const amount =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : NaN;
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

function serializeBucket(row?: DbBucketRow) {
  if (!row) {
    return {
      requests: 0,
      requests2xx: 0,
      requests4xx: 0,
      requests5xx: 0,
      upstreamErrors: 0,
      fallbacks: 0,
      tokens: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        total: 0,
        cacheHitRate: 0,
      },
      estimatedSpend: 0,
      latency: percentiles([]),
      ttft: percentiles([]),
      statusBreakdown: {},
    };
  }

  const input = Number(row.tokens_input) || 0;
  const output = Number(row.tokens_output) || 0;
  const cacheRead = Number(row.tokens_cache_read) || 0;
  const cacheWrite = Number(row.tokens_cache_write) || 0;
  const reasoning = Number(row.tokens_reasoning) || 0;
  const denom = input + cacheRead + cacheWrite;
  const cacheHitRate = denom > 0 ? Number((cacheRead / denom).toFixed(4)) : 0;

  return {
    requests: Number(row.requests) || 0,
    requests2xx: Number(row.requests_2xx) || 0,
    requests4xx: Number(row.requests_4xx) || 0,
    requests5xx: Number(row.requests_5xx) || 0,
    upstreamErrors: Number(row.upstream_errors) || 0,
    fallbacks: Number(row.fallbacks) || 0,
    tokens: {
      input,
      output,
      cacheRead,
      cacheWrite,
      reasoning,
      total: input + cacheRead + cacheWrite + output,
      cacheHitRate,
    },
    estimatedSpend: readEstimatedSpend(row.estimated_spend),
    costCoverage: databaseGatewayCostCoverage(
      row.requests,
      row.cost_priced_requests,
      row.cost_partial_requests,
    ),
    latency: percentiles(row.lat || []),
    ttft: percentiles(row.ttft || []),
    statusBreakdown: row.status_breakdown || {},
  };
}

let _sql: postgres.Sql | null = null;

function getSql(): postgres.Sql | null {
  const url = process.env.POSTGRES_URL || process.env.DATABASE_URL;
  if (!url) return null;
  if (!_sql) {
    _sql = postgres(url, {
      max: 2,
      idle_timeout: 10,
      connect_timeout: 3,
    });
  }
  return _sql;
}

export async function getMetricsSnapshotFromDb() {
  const sql = getSql();
  if (!sql) return null;

  try {
    // Neon may use transaction pooling: SET LOCAL applies to this
    // transaction without relying on startup or persistent session state.
    const [bucketRows, dailyRows] = await sql.begin(async (tx) => {
      await tx`SET LOCAL statement_timeout = '3000ms'`;
      return Promise.all([
        tx<DbBucketRow[]>`SELECT * FROM gw_metrics_buckets`,
        tx<
          {
            day: string;
            scope: string;
            name: string;
            requests: string | number;
            requests_2xx: string | number;
            requests_4xx: string | number;
            requests_5xx: string | number;
            upstream_errors: string | number;
            fallbacks: string | number;
            tokens_input: string | number;
            tokens_output: string | number;
            tokens_cache_read: string | number;
            tokens_cache_write: string | number;
            tokens_reasoning: string | number;
            estimated_spend: number;
            cost_priced_requests?: string | number;
            cost_partial_requests?: string | number;
          }[]
        >`SELECT * FROM gw_metrics_daily ORDER BY day DESC LIMIT 50`,
      ]);
    });

    const globalRow = bucketRows.find(
      (r) => r.scope === "global" && r.name === "_",
    );
    // An empty/missing global row is not evidence of zero usage.
    if (!globalRow) return null;
    const global = serializeBucket(globalRow);

    const byProvider: Record<string, ReturnType<typeof serializeBucket>> = {};
    const byModel: Record<string, ReturnType<typeof serializeBucket>> = {};

    for (const r of bucketRows) {
      if (r.scope === "provider") {
        byProvider[r.name] = serializeBucket(r);
      } else if (r.scope === "model") {
        byModel[r.name] = serializeBucket(r);
      }
    }

    const daily = dailyRows.map((r) => ({
      day: r.day,
      scope: r.scope,
      name: r.name,
      requests: Number(r.requests) || 0,
      requests2xx: Number(r.requests_2xx) || 0,
      requests4xx: Number(r.requests_4xx) || 0,
      requests5xx: Number(r.requests_5xx) || 0,
      upstreamErrors: Number(r.upstream_errors) || 0,
      fallbacks: Number(r.fallbacks) || 0,
      tokens: {
        input: Number(r.tokens_input) || 0,
        output: Number(r.tokens_output) || 0,
        cacheRead: Number(r.tokens_cache_read) || 0,
        cacheWrite: Number(r.tokens_cache_write) || 0,
        reasoning: Number(r.tokens_reasoning) || 0,
      },
      estimatedSpend: readEstimatedSpend(r.estimated_spend),
      costCoverage: databaseGatewayCostCoverage(
        r.requests,
        r.cost_priced_requests,
        r.cost_partial_requests,
      ),
    }));

    return {
      metricsSource: "database-snapshot" as const,
      global,
      byProvider,
      byModel,
      providers: Object.keys(byProvider),
      modelCount: Object.keys(byModel).length,
      providerCount: Object.keys(byProvider).length,
      daily,
      metricsBackend: "postgres",
      definitions: { upstreamTimeoutMs: "120000" },
    };
  } catch (error) {
    console.error("[gateway-metrics] DB fallback failed:", error);
    return null;
  }
}
