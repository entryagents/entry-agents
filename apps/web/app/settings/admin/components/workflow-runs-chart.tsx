"use client";

import { useMemo, useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { WorkflowTelemetrySummary } from "@/lib/db/workflow-telemetry";

function formatCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem === 0 ? `${m}m` : `${m}m ${rem}s`;
}

interface WorkflowChartRow {
  workflowRunId: string;
  shortId: string;
  modelId: string;
  estimatedEvents: number;
  durationSec: number;
  durationMs: number;
  llmSteps: number;
  totalStepCalls: number;
}

function WorkflowTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: WorkflowChartRow }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  return (
    <div className="min-w-[200px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-1.5 font-mono font-medium text-foreground">
        {row.workflowRunId.slice(0, 22)}
      </p>
      <p className="mb-2 font-mono text-muted-foreground">{row.modelId}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Est. events</span>
          <span className="font-medium text-foreground">
            {formatCount(row.estimatedEvents)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Duration</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {formatDuration(row.durationMs)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Steps</span>
          <span className="text-muted-foreground">
            {formatCount(row.llmSteps)} / {formatCount(row.totalStepCalls)}
          </span>
        </div>
      </div>
    </div>
  );
}

export function WorkflowRunsChart({
  runs,
  onSelectRun,
}: {
  runs: WorkflowTelemetrySummary["topRuns"];
  onSelectRun: (runId: string) => void;
}) {
  const [metric, setMetric] = useState<"events" | "duration">("events");

  const chartData = useMemo<WorkflowChartRow[]>(() => {
    return runs.slice(0, 12).map((r) => ({
      workflowRunId: r.workflowRunId,
      shortId: r.workflowRunId.slice(0, 10),
      modelId: r.modelId ?? "default",
      estimatedEvents: r.estimatedEvents,
      durationSec: Math.round((r.durationMs / 1000) * 10) / 10,
      durationMs: r.durationMs,
      llmSteps: r.llmSteps,
      totalStepCalls: r.totalStepCalls,
    }));
  }, [runs]);

  if (chartData.length === 0) return null;

  return (
    <div className="space-y-3 rounded-lg border border-border/70 bg-muted/15 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          Highest-volume runs (click bar to inspect lifecycle)
        </span>
        <div className="flex items-center gap-0.5 rounded-lg border border-border/80 bg-background/60 p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setMetric("events")}
            className={`rounded-md px-2.5 py-1 font-medium transition-colors duration-150 ${
              metric === "events"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Est. events
          </button>
          <button
            type="button"
            onClick={() => setMetric("duration")}
            className={`rounded-md px-2.5 py-1 font-medium transition-colors duration-150 ${
              metric === "duration"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Duration (s)
          </button>
        </div>
      </div>

      <div className="h-48 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart
            data={chartData}
            margin={{ top: 6, right: 12, left: 4, bottom: 0 }}
          >
            <CartesianGrid
              stroke="var(--border)"
              strokeDasharray="3 3"
              strokeOpacity={0.55}
              vertical={false}
            />
            <XAxis
              dataKey="shortId"
              tick={{ fill: "var(--muted-foreground)", fontSize: 10 }}
              axisLine={false}
              tickLine={false}
            />
            <YAxis
              tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
              axisLine={false}
              tickLine={false}
              width={56}
              tickFormatter={(v: number) =>
                metric === "duration" ? `${v}s` : formatCount(v)
              }
            />
            <Tooltip
              cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
              content={<WorkflowTooltip />}
            />
            <Bar
              dataKey={metric === "events" ? "estimatedEvents" : "durationSec"}
              fill={metric === "events" ? "#78716c" : "#10b981"}
              radius={[4, 4, 0, 0]}
              maxBarSize={28}
              className="cursor-pointer"
              onClick={(entry) => {
                const payload = entry as unknown as {
                  workflowRunId?: string;
                };
                if (payload?.workflowRunId) {
                  onSelectRun(payload.workflowRunId);
                }
              }}
            />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
