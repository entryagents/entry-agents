"use client";

import { useEffect, useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Database, Download, HardDrive, Layers, Table2 } from "lucide-react";
import type {
  AdminDatabaseTelemetry,
  DatabaseTableStatRow,
} from "@/lib/db/admin-database-telemetry";

function formatCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function formatMb(mb: number): string {
  return `${mb.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} MB`;
}

function TableSizeTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: DatabaseTableStatRow }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="min-w-[208px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-1.5 font-mono font-medium text-foreground">
        {row.tableName}
      </p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Total size</span>
          <span className="font-medium text-foreground">
            {formatMb(row.totalMb)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Table / Index</span>
          <span className="text-muted-foreground">
            {formatMb(row.tableMb)} / {formatMb(row.indexMb)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Live rows</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {formatCount(row.liveRows)}
          </span>
        </div>
        {row.deadRows > 0 ? (
          <div className="flex justify-between gap-4">
            <span className="font-sans text-muted-foreground">Dead tuples</span>
            <span className="text-amber-600 dark:text-amber-400">
              {formatCount(row.deadRows)}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function AdminDatabaseTelemetryPanel() {
  const [data, setData] = useState<AdminDatabaseTelemetry | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/admin/database-telemetry", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: AdminDatabaseTelemetry | null) => {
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
    return <div className="h-56 rounded-xl border border-border bg-card p-4" />;
  }

  if (!data) return null;

  const topChartTables = data.tables.slice(0, 10);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Postgres database size
            </span>
            <HardDrive
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatMb(data.totalDatabaseMb)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Includes tables, TOAST, and indexes
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Live rows (top 20 tables)
            </span>
            <Table2
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(data.totalLiveRows)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            Across {formatCount(data.totalTables)} tracked relations
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Dead tuples (bloat)
            </span>
            <Layers
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(data.totalDeadRows)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Reclaimed automatically by autovacuum
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="overflow-hidden rounded-xl border border-border bg-card lg:col-span-6">
          <div className="flex items-center gap-2 border-b border-border px-4 py-3">
            <Database
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
            <div>
              <h3 className="text-sm font-medium text-foreground">
                Largest Postgres tables (MB)
              </h3>
              <p className="text-xs text-muted-foreground">
                Total relation size including indexes
              </p>
            </div>
          </div>
          <div className="p-4">
            <div className="h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={topChartTables}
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
                    tickFormatter={(v: number) => `${v} MB`}
                  />
                  <YAxis
                    type="category"
                    dataKey="tableName"
                    width={148}
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                    content={<TableSizeTooltip />}
                  />
                  <Bar
                    dataKey="totalMb"
                    fill="#78716c"
                    radius={[0, 4, 4, 0]}
                    maxBarSize={18}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-border bg-card lg:col-span-6">
          <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
            <div>
              <h3 className="text-sm font-medium text-foreground">
                Table row counts &amp; index footprint
              </h3>
              <p className="text-xs text-muted-foreground">
                Estimated live rows and storage split from pg_stat_user_tables
              </p>
            </div>
            {data.tables.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  const header = [
                    "table_name",
                    "live_rows",
                    "dead_rows",
                    "table_mb",
                    "index_mb",
                    "total_mb",
                  ];
                  const csvRows = [
                    header.join(","),
                    ...data.tables.map((t) =>
                      [
                        JSON.stringify(t.tableName),
                        t.liveRows,
                        t.deadRows,
                        t.tableMb.toFixed(2),
                        t.indexMb.toFixed(2),
                        t.totalMb.toFixed(2),
                      ].join(","),
                    ),
                  ];
                  const blob = new Blob([csvRows.join("\n")], {
                    type: "text/csv;charset=utf-8",
                  });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = `entry-postgres-tables-${new Date().toISOString().slice(0, 10)}.csv`;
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
          <div className="max-h-72 overflow-x-auto overflow-y-auto">
            <table className="w-full min-w-[440px] text-left text-xs">
              <thead className="sticky top-0 border-b border-border bg-muted/30 text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">Table</th>
                  <th className="px-3 py-2 text-right font-medium">
                    Live rows
                  </th>
                  <th className="px-3 py-2 text-right font-medium">Table</th>
                  <th className="px-3 py-2 text-right font-medium">Indexes</th>
                  <th className="px-4 py-2 text-right font-medium">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60 font-mono tabular-nums">
                {data.tables.map((t) => (
                  <tr key={t.tableName} className="hover:bg-muted/20">
                    <td className="px-4 py-2 text-foreground">{t.tableName}</td>
                    <td className="px-3 py-2 text-right text-foreground">
                      {formatCount(t.liveRows)}
                    </td>
                    <td className="px-3 py-2 text-right text-muted-foreground">
                      {formatMb(t.tableMb)}
                    </td>
                    <td className="px-3 py-2 text-right text-muted-foreground">
                      {formatMb(t.indexMb)}
                    </td>
                    <td className="px-4 py-2 text-right font-medium text-foreground">
                      {formatMb(t.totalMb)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
