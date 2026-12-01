"use client";

import { AlertTriangle } from "lucide-react";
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
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { getAdminActivity } from "@/lib/admin/actions";
import type { AdminActivityDayRow } from "@/lib/db/admin-activity";

const CHART_DAYS = 14;

function formatShortDate(dateStr: string): string {
  return new Date(`${dateStr}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
}

function ActivityTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{
    payload?: {
      label: string;
      totalRuns: number;
      completedRuns: number;
      failedRuns: number;
    };
  }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  return (
    <div className="min-w-[160px] rounded-lg border border-border bg-popover/95 p-2.5 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-1.5 font-medium text-foreground">{row.label}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Completed</span>
          <span className="text-foreground">
            {row.completedRuns.toLocaleString("en-US")}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Failed</span>
          <span
            className={
              row.failedRuns > 0 ? "text-destructive" : "text-muted-foreground"
            }
          >
            {row.failedRuns.toLocaleString("en-US")}
          </span>
        </div>
      </div>
    </div>
  );
}

export function AdminActivityChart() {
  const [data, setData] = useState<AdminActivityDayRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getAdminActivity(CHART_DAYS)
      .then((rows) => {
        if (!cancelled) setData(rows);
      })
      .catch(() => {
        if (!cancelled) setError("Failed to load activity trend");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const { chartData, summary } = useMemo(() => {
    if (!data || data.length === 0) {
      return {
        chartData: [],
        summary: { total: 0, failed: 0, successRate: 100 },
      };
    }
    const total = data.reduce((acc, d) => acc + d.totalRuns, 0);
    const failed = data.reduce((acc, d) => acc + d.failedRuns, 0);
    const successRate =
      total > 0 ? Math.round(((total - failed) / total) * 1000) / 10 : 100;
    return {
      chartData: data.map((d) => ({
        label: formatShortDate(d.date),
        totalRuns: d.totalRuns,
        completedRuns: Math.max(0, d.totalRuns - d.failedRuns),
        failedRuns: d.failedRuns,
      })),
      summary: { total, failed, successRate },
    };
  }, [data]);

  return (
    <Card className="rounded-xl border-border/70">
      <CardHeader className="flex flex-col gap-3 pb-2 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <CardTitle className="text-base font-medium">
            Agent turn activity
          </CardTitle>
          <CardDescription className="text-xs">
            Completed and failed turns over the last {CHART_DAYS} days
          </CardDescription>
        </div>

        {data ? (
          <div className="flex flex-wrap items-center gap-5 text-xs">
            <div className="flex flex-col">
              <span className="text-muted-foreground">Total turns</span>
              <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                {summary.total.toLocaleString("en-US")}
              </span>
            </div>
            <div className="flex flex-col">
              <span className="text-muted-foreground">Success rate</span>
              <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                {summary.successRate}%
              </span>
            </div>
            <div className="flex flex-col">
              <span className="text-muted-foreground">Failed</span>
              <span className="font-mono text-sm font-semibold tabular-nums text-destructive">
                {summary.failed.toLocaleString("en-US")}
              </span>
            </div>
          </div>
        ) : null}
      </CardHeader>

      <CardContent className="pt-2">
        {error ? (
          <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
            <AlertTriangle className="size-4 shrink-0" strokeWidth={1.5} />
            {error}
          </div>
        ) : data ? (
          <div className="h-[220px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={chartData}
                margin={{ top: 8, right: 8, left: 0, bottom: 0 }}
              >
                <CartesianGrid
                  strokeDasharray="3 3"
                  vertical={false}
                  stroke="currentColor"
                  strokeOpacity={0.1}
                />
                <XAxis
                  dataKey="label"
                  tickLine={false}
                  axisLine={false}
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
                  width={54}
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
                  cursor={{ fill: "currentColor", fillOpacity: 0.05 }}
                  content={<ActivityTooltip />}
                />
                <Bar
                  dataKey="completedRuns"
                  stackId="a"
                  fill="#78716c"
                  fillOpacity={0.75}
                  radius={[0, 0, 0, 0]}
                  maxBarSize={28}
                />
                <Bar
                  dataKey="failedRuns"
                  stackId="a"
                  fill="#ef4444"
                  radius={[4, 4, 0, 0]}
                  maxBarSize={28}
                />
              </BarChart>
            </ResponsiveContainer>
          </div>
        ) : (
          <div className="py-6 text-sm text-muted-foreground">Loading…</div>
        )}
      </CardContent>
    </Card>
  );
}
