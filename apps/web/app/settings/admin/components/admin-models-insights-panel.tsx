"use client";

import { useEffect, useMemo, useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Award, Cpu, DollarSign, Download } from "lucide-react";
import {
  getAdminModelCatalog,
  type AdminModelCatalogRow,
} from "@/lib/admin/actions";
import type {
  AdminBenchmarksAnalytics,
  BenchmarkModelRow,
} from "@/lib/db/admin-benchmarks-analytics";

function formatCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

interface PricingRow {
  id: string;
  shortName: string;
  inputPerM: number;
  outputPerM: number;
  contextWindow: number;
}

function PricingTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: PricingRow }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="min-w-[200px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-2 font-mono font-medium text-foreground">{row.id}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Input / 1M</span>
          <span className="text-foreground">${row.inputPerM.toFixed(2)}</span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Output / 1M</span>
          <span className="font-medium text-emerald-600 dark:text-emerald-400">
            ${row.outputPerM.toFixed(2)}
          </span>
        </div>
        {row.contextWindow > 0 ? (
          <div className="flex justify-between gap-4">
            <span className="font-sans text-muted-foreground">Context</span>
            <span className="text-muted-foreground">
              {formatCount(row.contextWindow)}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function BenchmarkTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: BenchmarkModelRow }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="min-w-[200px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-2 font-mono font-medium text-foreground">
        {row.modelId}
      </p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Pass rate</span>
          <span className="font-medium text-emerald-600 dark:text-emerald-400">
            {row.passRatePct.toFixed(1)}%
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Tasks</span>
          <span className="text-foreground">
            {formatCount(row.passedTasks)} / {formatCount(row.totalTasks)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Avg latency</span>
          <span className="text-muted-foreground">
            {row.avgLatencyMs >= 1000
              ? `${(row.avgLatencyMs / 1000).toFixed(1)}s`
              : `${formatCount(row.avgLatencyMs)}ms`}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Avg cost</span>
          <span className="text-muted-foreground">
            ${row.avgCostUsd.toFixed(4)}
          </span>
        </div>
      </div>
    </div>
  );
}

export function AdminModelsInsightsPanel() {
  const [catalog, setCatalog] = useState<AdminModelCatalogRow[]>([]);
  const [benchmarks, setBenchmarks] = useState<AdminBenchmarksAnalytics | null>(
    null,
  );
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      getAdminModelCatalog().catch(() => []),
      fetch("/api/admin/benchmarks-analytics", { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null),
    ])
      .then(([cat, bench]) => {
        if (!cancelled) {
          setCatalog(cat);
          setBenchmarks(bench as AdminBenchmarksAnalytics | null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const pricingData = useMemo<PricingRow[]>(() => {
    return catalog
      .filter(
        (m) =>
          !m.hardBlocked &&
          !m.adminDisabled &&
          typeof m.cost?.output === "number",
      )
      .map((m) => ({
        id: m.id,
        shortName: m.id.length > 26 ? `${m.id.slice(0, 24)}…` : m.id,
        inputPerM: m.cost?.input ?? 0,
        outputPerM: m.cost?.output ?? 0,
        contextWindow: m.contextWindow ?? 0,
      }))
      .sort((a, b) => b.outputPerM - a.outputPerM)
      .slice(0, 12);
  }, [catalog]);

  const liveModelsCount = catalog.filter(
    (m) => !m.hardBlocked && !m.adminDisabled,
  ).length;
  const disabledModelsCount = catalog.filter(
    (m) => m.adminDisabled && !m.hardBlocked,
  ).length;

  if (loading) {
    return (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        {Array.from({ length: 3 }).map((_, idx) => (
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

  return (
    <div className="space-y-4">
      {/* KPI strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Active models
            </span>
            <Cpu className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(liveModelsCount)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCount(disabledModelsCount)} disabled ·{" "}
            {formatCount(catalog.length)} in catalog
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Benchmark tasks graded
            </span>
            <Award className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(benchmarks?.totalGradedTasks ?? 0)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {(benchmarks?.overallPassRatePct ?? 0).toFixed(1)}% overall pass
            rate
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Benchmark runs
            </span>
            <DollarSign
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(benchmarks?.totalRuns ?? 0)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCount(benchmarks?.byModel.length ?? 0)} models evaluated
          </p>
        </div>
      </div>

      {/* Pricing chart + Benchmark pass rates */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
            <div>
              <h3 className="text-sm font-medium text-foreground">
                Live model pricing ($ / 1,000,000 tokens)
              </h3>
              <p className="text-xs text-muted-foreground">
                Top 12 active models sorted by output token price
              </p>
            </div>
            {catalog.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  const header = [
                    "model_id",
                    "status",
                    "input_per_1m_usd",
                    "output_per_1m_usd",
                    "context_window",
                  ];
                  const csvRows = [
                    header.join(","),
                    ...catalog.map((m) =>
                      [
                        JSON.stringify(m.id),
                        m.hardBlocked
                          ? "hard_blocked"
                          : m.adminDisabled
                            ? "disabled"
                            : "active",
                        (m.cost?.input ?? 0).toFixed(4),
                        (m.cost?.output ?? 0).toFixed(4),
                        m.contextWindow ?? 0,
                      ].join(","),
                    ),
                  ];
                  const blob = new Blob([csvRows.join("\n")], {
                    type: "text/csv;charset=utf-8",
                  });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = `entry-model-catalog-${new Date().toISOString().slice(0, 10)}.csv`;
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
            {pricingData.length === 0 ? (
              <div className="flex h-60 items-center justify-center text-xs text-muted-foreground">
                No pricing metadata available
              </div>
            ) : (
              <div
                style={{ height: Math.max(240, pricingData.length * 30 + 20) }}
                className="w-full"
              >
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={pricingData}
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
                      tickFormatter={(v: number) => `$${v}`}
                    />
                    <YAxis
                      type="category"
                      dataKey="shortName"
                      width={160}
                      tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <Tooltip
                      cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                      content={<PricingTooltip />}
                    />
                    <Bar
                      dataKey="inputPerM"
                      fill="#78716c"
                      radius={[0, 3, 3, 0]}
                      maxBarSize={12}
                    />
                    <Bar
                      dataKey="outputPerM"
                      fill="#10b981"
                      radius={[0, 3, 3, 0]}
                      maxBarSize={12}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="border-b border-border px-4 py-3">
            <h3 className="text-sm font-medium text-foreground">
              Benchmark pass rate by model
            </h3>
            <p className="text-xs text-muted-foreground">
              Eval suite accuracy across all graded harness runs
            </p>
          </div>
          <div className="p-4">
            {!benchmarks || benchmarks.byModel.length === 0 ? (
              <div className="flex h-60 items-center justify-center text-xs text-muted-foreground">
                No benchmark evaluation results recorded yet
              </div>
            ) : (
              <div
                style={{
                  height: Math.max(240, benchmarks.byModel.length * 30 + 20),
                }}
                className="w-full"
              >
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={benchmarks.byModel.slice(0, 12)}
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
                      dataKey="shortName"
                      width={160}
                      tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <Tooltip
                      cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                      content={<BenchmarkTooltip />}
                    />
                    <Bar
                      dataKey="passRatePct"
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
    </div>
  );
}
