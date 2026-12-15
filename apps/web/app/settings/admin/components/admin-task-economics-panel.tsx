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
import type {
  AdminTaskEconomics,
  TaskEconomicsDailyPoint,
  TaskEconomicsRunRow,
  TaskRunStatus,
} from "@/lib/db/admin-task-economics";
import { cn } from "@/lib/utils";

function usd(n: number | null): string {
  if (n === null) return "—";
  if (n > 0 && n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function count(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function shortModel(id: string | null): string {
  if (!id) return "unknown";
  return id.split("/").pop() ?? id;
}

const STATUS_LABEL: Record<TaskRunStatus, string> = {
  completed: "Completed",
  failed: "Failed",
  aborted: "Stopped",
};

const STATUS_DOT: Record<TaskRunStatus, string> = {
  completed: "bg-emerald-500",
  failed: "bg-destructive",
  aborted: "bg-muted-foreground/60",
};

function Stat({
  label,
  value,
  meta,
}: {
  label: string;
  value: string;
  meta: string;
}) {
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
        {value}
      </p>
      <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
        {meta}
      </p>
    </div>
  );
}

function DailyTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: TaskEconomicsDailyPoint }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="min-w-[180px] rounded-lg border border-border bg-popover p-3 text-xs shadow-md">
      <p className="mb-2 font-mono font-medium text-foreground">{row.date}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">
            Completed · {row.completed}
          </span>
          <span className="text-foreground">{usd(row.completedUsd)}</span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">
            Failed or stopped · {row.wasted}
          </span>
          <span className="text-destructive">{usd(row.wastedUsd)}</span>
        </div>
      </div>
    </div>
  );
}

function RunList({
  title,
  runs,
  empty,
}: {
  title: string;
  runs: TaskEconomicsRunRow[];
  empty: string;
}) {
  return (
    <section className="min-w-0 rounded-xl border border-border bg-card">
      <h3 className="border-b border-border px-4 py-3 text-sm font-medium text-foreground">
        {title}
      </h3>
      {runs.length === 0 ? (
        <p className="px-4 py-6 text-center text-xs text-muted-foreground">
          {empty}
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {runs.map((r) => (
            <li key={r.id} className="px-4 py-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      STATUS_DOT[r.status],
                    )}
                    aria-label={STATUS_LABEL[r.status]}
                  />
                  <a
                    href={`/chats/${r.sessionId}`}
                    className="truncate text-sm text-foreground transition-colors duration-150 hover:text-muted-foreground"
                  >
                    {r.title}
                  </a>
                </div>
                <span className="shrink-0 font-mono text-sm tabular-nums text-foreground">
                  {usd(r.totalUsd)}
                </span>
              </div>
              <p className="mt-1 truncate pl-3.5 font-mono text-xs tabular-nums text-muted-foreground">
                {shortModel(r.modelId)} · {duration(r.durationMs)} · {r.vcpus}{" "}
                vCPU · model {usd(r.modelUsd)} · sandbox {usd(r.sandboxUsd)} ·{" "}
                {tokens(r.inputTokens)} in / {tokens(r.outputTokens)} out
              </p>
              {r.status === "failed" && r.errorMessage ? (
                <p className="mt-1 truncate pl-3.5 font-mono text-xs text-destructive/80">
                  {r.errorMessage}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function AdminTaskEconomicsPanel({
  windowRange = "30d",
}: {
  windowRange?: string;
}) {
  const [data, setData] = useState<AdminTaskEconomics | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetch(
      `/api/admin/task-economics?window=${encodeURIComponent(windowRange)}`,
      { cache: "no-store" },
    )
      .then((res) => (res.ok ? res.json() : null))
      .then((json: AdminTaskEconomics | null) => {
        if (!cancelled && json) setData(json);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [windowRange]);

  if (loading && !data) {
    return (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, idx) => (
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

  if (!data) {
    return (
      <div className="rounded-xl border border-border bg-card p-6 text-center text-xs text-muted-foreground">
        Unable to load task economics
      </div>
    );
  }

  const { byStatus, overall } = data;
  const completed = byStatus.completed.runs;
  const notCompleted = byStatus.failed.runs + byStatus.aborted.runs;
  const successPct = overall.runs > 0 ? (completed / overall.runs) * 100 : 0;

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
        <h2 className="text-base font-medium text-foreground">
          Cost per completed task
        </h2>
        <p className="text-xs text-muted-foreground">
          Model spend plus sandbox runtime at list rate · last {data.window}
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat
          label="Cost per completed task"
          value={usd(data.costPerCompletedUsd)}
          meta={`${usd(data.directCostPerCompletedUsd)} excluding failed runs`}
        />
        <Stat
          label="Spent on failed or stopped runs"
          value={usd(data.wastedUsd)}
          meta={`${data.wastedSharePct.toFixed(1)}% of ${usd(overall.totalUsd)} total`}
        />
        <Stat
          label="Completion rate"
          value={`${successPct.toFixed(1)}%`}
          meta={`${count(completed)} completed · ${count(byStatus.failed.runs)} failed · ${count(byStatus.aborted.runs)} stopped`}
        />
        <Stat
          label="Cache hit rate"
          value={`${data.cacheHitPct.toFixed(1)}%`}
          meta={`${tokens(overall.cachedInputTokens)} of ${tokens(overall.inputTokens)} input tokens`}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <section className="min-w-0 rounded-xl border border-border bg-card p-4 lg:col-span-2">
          <div className="mb-3 flex items-center justify-between gap-3">
            <h3 className="text-sm font-medium text-foreground">Daily spend</h3>
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-sm bg-foreground/70" />
                Completed
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-sm bg-destructive/70" />
                Failed or stopped
              </span>
            </div>
          </div>
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data.daily} margin={{ left: 0, right: 4 }}>
                <CartesianGrid
                  vertical={false}
                  stroke="var(--border)"
                  strokeDasharray="2 4"
                />
                <XAxis
                  dataKey="date"
                  tickFormatter={(d: string) => d.slice(5)}
                  tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
                  tickLine={false}
                  axisLine={false}
                  minTickGap={16}
                />
                <YAxis
                  tickFormatter={(v: number) => `$${v.toFixed(2)}`}
                  tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
                  tickLine={false}
                  axisLine={false}
                  width={52}
                />
                <Tooltip
                  content={<DailyTooltip />}
                  cursor={{ fill: "var(--muted)", opacity: 0.4 }}
                />
                <Bar
                  dataKey="completedUsd"
                  stackId="a"
                  fill="var(--foreground)"
                  fillOpacity={0.7}
                />
                <Bar
                  dataKey="wastedUsd"
                  stackId="a"
                  fill="var(--destructive)"
                  fillOpacity={0.7}
                  radius={[3, 3, 0, 0]}
                />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </section>

        <section className="min-w-0 rounded-xl border border-border bg-card p-4">
          <h3 className="mb-3 text-sm font-medium text-foreground">
            Where the money goes
          </h3>
          <dl className="space-y-2 font-mono text-xs tabular-nums">
            {(
              [
                ["Model spend", overall.modelUsd],
                ["Sandbox runtime", overall.sandboxUsd],
                ["Completed runs", byStatus.completed.totalUsd],
                ["Failed runs", byStatus.failed.totalUsd],
                ["Stopped runs", byStatus.aborted.totalUsd],
              ] as const
            ).map(([label, value]) => (
              <div key={label} className="flex justify-between gap-4">
                <dt className="font-sans text-muted-foreground">{label}</dt>
                <dd className="text-foreground">{usd(value)}</dd>
              </div>
            ))}
            <div className="flex justify-between gap-4 border-t border-border pt-2">
              <dt className="font-sans text-muted-foreground">Runtime total</dt>
              <dd className="text-foreground">
                {duration(overall.durationMs)}
              </dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="font-sans text-muted-foreground">
                Avg failed run
              </dt>
              <dd className="text-foreground">
                {notCompleted > 0 ? usd(data.wastedUsd / notCompleted) : "—"}
              </dd>
            </div>
          </dl>
          {data.unattributedRuns > 0 ? (
            <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
              {count(data.unattributedRuns)} runs predate per-run tracking and
              show sandbox cost only. {usd(data.unattributedModelUsd)} of model
              spend is not linked to a run.
            </p>
          ) : null}
        </section>
      </div>

      <section className="min-w-0 overflow-hidden rounded-xl border border-border bg-card">
        <h3 className="border-b border-border px-4 py-3 text-sm font-medium text-foreground">
          By model
        </h3>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-xs">
            <thead>
              <tr className="border-b border-border text-left text-muted-foreground">
                <th className="px-4 py-2 font-medium">Model</th>
                <th className="px-4 py-2 text-right font-medium">Completed</th>
                <th className="px-4 py-2 text-right font-medium">
                  Failed or stopped
                </th>
                <th className="px-4 py-2 text-right font-medium">Spend</th>
                <th className="px-4 py-2 text-right font-medium">Wasted</th>
                <th className="px-4 py-2 text-right font-medium">
                  Per completed
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border font-mono tabular-nums">
              {data.byModel.map((m) => (
                <tr key={m.modelId}>
                  <td className="max-w-[220px] truncate px-4 py-2 text-foreground">
                    {shortModel(m.modelId)}
                  </td>
                  <td className="px-4 py-2 text-right">{count(m.completed)}</td>
                  <td className="px-4 py-2 text-right">
                    {count(m.failedOrAborted)}
                  </td>
                  <td className="px-4 py-2 text-right">{usd(m.totalUsd)}</td>
                  <td className="px-4 py-2 text-right text-muted-foreground">
                    {usd(m.wastedUsd)}
                  </td>
                  <td className="px-4 py-2 text-right text-foreground">
                    {usd(m.costPerCompletedUsd)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <RunList
          title="Costliest runs"
          runs={data.costliestRuns}
          empty="No runs in this window"
        />
        <RunList
          title="Recent failed or stopped runs"
          runs={data.recentWasted}
          empty="No failed or stopped runs in this window"
        />
      </div>
    </div>
  );
}
