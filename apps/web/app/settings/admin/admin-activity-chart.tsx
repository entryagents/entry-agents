"use client";

import { AlertTriangle } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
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
const VIEW_W = 720;
const VIEW_H = 196;
const PAD_L = 44;
const PAD_R = 12;
const PAD_T = 14;
const PAD_B = 28;
const PLOT_W = VIEW_W - PAD_L - PAD_R;
const PLOT_H = VIEW_H - PAD_T - PAD_B;

function formatShortDate(dateStr: string): string {
  return new Date(`${dateStr}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
}

function formatWeekday(dateStr: string): string {
  return new Date(`${dateStr}T00:00:00Z`).toLocaleDateString("en-US", {
    weekday: "short",
  });
}

/**
 * High-craft 14-day agent-turn chart with muted horizontal gridlines,
 * mono tabular-nums Y-axis, stacked success/failed bars, trend line,
 * and interactive hover inspection.
 */
export function AdminActivityChart() {
  const [data, setData] = useState<AdminActivityDayRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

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

  const summary = useMemo(() => {
    if (!data || data.length === 0) {
      return { total: 0, failed: 0, successRate: 100, maxRuns: 1 };
    }
    const total = data.reduce((acc, d) => acc + d.totalRuns, 0);
    const failed = data.reduce((acc, d) => acc + d.failedRuns, 0);
    const successRate =
      total > 0 ? Math.round(((total - failed) / total) * 1000) / 10 : 100;
    const maxRuns = Math.max(1, ...data.map((d) => d.totalRuns));
    return { total, failed, successRate, maxRuns };
  }, [data]);

  const activeDay =
    data && hoveredIndex !== null ? (data[hoveredIndex] ?? null) : null;

  const yTicks = [0, 0.5, 1].map((ratio) => ({
    y: PAD_T + PLOT_H * (1 - ratio),
    value: Math.round(summary.maxRuns * ratio),
  }));

  const stepX = data && data.length > 0 ? PLOT_W / data.length : PLOT_W;
  const barW = Math.max(8, Math.min(28, stepX * 0.56));

  const trendPoints =
    data
      ?.map((d, i) => {
        const cx = PAD_L + i * stepX + stepX / 2;
        const cy = PAD_T + PLOT_H * (1 - d.totalRuns / summary.maxRuns);
        return `${cx.toFixed(1)},${cy.toFixed(1)}`;
      })
      .join(" ") ?? "";

  return (
    <Card className="border-border/70">
      <CardHeader className="flex flex-col gap-3 pb-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <CardTitle className="text-base font-medium">
            Agent turn activity
          </CardTitle>
          <CardDescription>
            Completed and failed turns over the last {CHART_DAYS} days
          </CardDescription>
        </div>

        {data ? (
          <div className="flex flex-wrap items-center gap-4 text-xs">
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

      <CardContent className="space-y-3">
        {error ? (
          <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
            <AlertTriangle className="size-4 shrink-0" strokeWidth={1.5} />
            {error}
          </div>
        ) : data ? (
          <>
            <div className="flex h-6 items-center justify-between text-xs text-muted-foreground">
              {activeDay ? (
                <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums">
                  <span className="font-sans font-medium text-foreground">
                    {formatShortDate(activeDay.date)}
                  </span>
                  <span>
                    {activeDay.totalRuns.toLocaleString("en-US")} turns
                  </span>
                  {activeDay.failedRuns > 0 ? (
                    <span className="text-destructive">
                      {activeDay.failedRuns.toLocaleString("en-US")} failed
                    </span>
                  ) : null}
                </div>
              ) : (
                <span>Hover a day to inspect exact counts</span>
              )}
              <div className="flex items-center gap-3">
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-xs bg-foreground/75" />
                  Completed
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-xs bg-destructive" />
                  Failed
                </span>
              </div>
            </div>

            <div className="w-full overflow-x-auto">
              <svg
                viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
                className="h-[196px] w-full min-w-[420px] select-none"
                role="img"
                aria-label="14-day agent turn activity chart"
                onMouseLeave={() => setHoveredIndex(null)}
              >
                {/* Horizontal gridlines + Y-axis labels */}
                {yTicks.map((tick) => (
                  <g key={tick.y}>
                    <line
                      x1={PAD_L}
                      x2={VIEW_W - PAD_R}
                      y1={tick.y}
                      y2={tick.y}
                      stroke="currentColor"
                      strokeOpacity={0.1}
                      strokeDasharray={tick.value === 0 ? undefined : "3 3"}
                    />
                    <text
                      x={PAD_L - 8}
                      y={tick.y + 3.5}
                      textAnchor="end"
                      className="fill-muted-foreground font-mono text-[10px]"
                    >
                      {tick.value.toLocaleString("en-US")}
                    </text>
                  </g>
                ))}

                {/* Bars */}
                {data.map((day, i) => {
                  const cx = PAD_L + i * stepX + stepX / 2;
                  const x = cx - barW / 2;
                  const totalH =
                    day.totalRuns === 0
                      ? 2
                      : Math.max(2, (day.totalRuns / summary.maxRuns) * PLOT_H);
                  const failedH =
                    day.totalRuns > 0
                      ? (day.failedRuns / day.totalRuns) * totalH
                      : 0;
                  const totalY = PAD_T + PLOT_H - totalH;
                  const isHovered = hoveredIndex === i;

                  return (
                    <g
                      key={day.date}
                      onMouseEnter={() => setHoveredIndex(i)}
                      className="cursor-pointer"
                    >
                      {/* Full-height invisible hit target */}
                      <rect
                        x={PAD_L + i * stepX}
                        y={PAD_T}
                        width={stepX}
                        height={PLOT_H + PAD_B}
                        fill="transparent"
                      />
                      {isHovered ? (
                        <rect
                          x={PAD_L + i * stepX + 2}
                          y={PAD_T}
                          width={Math.max(0, stepX - 4)}
                          height={PLOT_H}
                          rx={4}
                          fill="currentColor"
                          fillOpacity={0.04}
                        />
                      ) : null}
                      <rect
                        x={x}
                        y={totalY}
                        width={barW}
                        height={totalH}
                        rx={3}
                        className="fill-foreground/75 transition-opacity duration-150"
                        opacity={
                          hoveredIndex === null || isHovered ? 0.85 : 0.4
                        }
                      />
                      {failedH > 0 ? (
                        <rect
                          x={x}
                          y={totalY}
                          width={barW}
                          height={Math.max(2, failedH)}
                          rx={3}
                          className="fill-destructive"
                        />
                      ) : null}
                      <text
                        x={cx}
                        y={VIEW_H - 8}
                        textAnchor="middle"
                        className="fill-muted-foreground font-mono text-[10px]"
                      >
                        {formatWeekday(day.date)}
                      </text>
                    </g>
                  );
                })}

                {/* Crisp trend line */}
                {trendPoints ? (
                  <polyline
                    points={trendPoints}
                    fill="none"
                    stroke="currentColor"
                    strokeOpacity={0.35}
                    strokeWidth={1.5}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    className="pointer-events-none"
                  />
                ) : null}
              </svg>
            </div>
          </>
        ) : (
          <div className="py-6 text-sm text-muted-foreground">Loading…</div>
        )}
      </CardContent>
    </Card>
  );
}
