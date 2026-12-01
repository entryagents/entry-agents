"use client";

import { Calendar, Clock, Flame, Trophy } from "lucide-react";
import { useState } from "react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type {
  AdminUserActivityHeatmap,
  AdminUserActivityHeatmapDay,
} from "@/lib/db/admin-user-deep-telemetry";
import { formatUsd } from "@/lib/format-usd";

function formatCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function intensityClass(events: number, maxEvents: number): string {
  if (events <= 0) return "bg-muted/50 border-border/50";
  const ratio = events / Math.max(1, maxEvents);
  if (ratio <= 0.25)
    return "bg-emerald-500/25 border-emerald-500/30 dark:bg-emerald-500/20";
  if (ratio <= 0.55)
    return "bg-emerald-500/50 border-emerald-500/50 dark:bg-emerald-500/45";
  if (ratio <= 0.8)
    return "bg-emerald-500/75 border-emerald-500/70 dark:bg-emerald-500/70";
  return "bg-emerald-500 border-emerald-600 dark:bg-emerald-400";
}

export function UserActivityHeatmapCard({
  heatmap,
}: {
  heatmap: AdminUserActivityHeatmap;
}) {
  const [hovered, setHovered] = useState<AdminUserActivityHeatmapDay | null>(
    null,
  );

  const maxEvents = Math.max(1, ...heatmap.days.map((d) => d.events));

  // Chunk 91 days into 13 columns (weeks) of 7 rows each
  const weeks: AdminUserActivityHeatmapDay[][] = [];
  for (let i = 0; i < heatmap.days.length; i += 7) {
    weeks.push(heatmap.days.slice(i, i + 7));
  }

  return (
    <Card className="rounded-xl border-border/70">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2 text-sm font-medium">
              <Calendar
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              91-day activity cadence &amp; streaks
            </CardTitle>
            <CardDescription className="text-xs">
              Daily usage intensity across the last 13 weeks (UTC)
            </CardDescription>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs">
            <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/25 px-2.5 py-1 font-mono tabular-nums text-foreground">
              <Flame className="size-3.5 text-emerald-500" strokeWidth={1.5} />
              {formatCount(heatmap.currentStreakDays)}d streak
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/25 px-2.5 py-1 font-mono tabular-nums text-muted-foreground">
              <Trophy className="size-3.5" strokeWidth={1.5} />
              Best {formatCount(heatmap.longestStreakDays)}d
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/25 px-2.5 py-1 font-mono tabular-nums text-muted-foreground">
              {formatCount(heatmap.activeDays91d)} / 91 active days
            </span>
            {heatmap.peakHourUtc !== null ? (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/25 px-2.5 py-1 font-mono tabular-nums text-muted-foreground">
                <Clock className="size-3.5" strokeWidth={1.5} />
                Peak {String(heatmap.peakHourUtc).padStart(2, "0")}:00 UTC
              </span>
            ) : null}
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-3">
        <div className="overflow-x-auto pb-1">
          <div className="inline-flex gap-1.5">
            {weeks.map((week, wIdx) => (
              <div key={wIdx} className="flex flex-col gap-1.5">
                {week.map((day) => (
                  <button
                    key={day.date}
                    type="button"
                    aria-label={`${day.date}: ${day.events} turns`}
                    onMouseEnter={() => setHovered(day)}
                    onFocus={() => setHovered(day)}
                    onMouseLeave={() => setHovered(null)}
                    className={`size-4 rounded-[3px] border transition-colors duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${intensityClass(day.events, maxEvents)}`}
                  />
                ))}
              </div>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5 text-xs">
          <div className="font-mono tabular-nums text-muted-foreground">
            {hovered ? (
              <span>
                <span className="font-medium text-foreground">
                  {hovered.date}
                </span>{" "}
                · {formatCount(hovered.events)} turns ·{" "}
                {formatCount(hovered.tokens)} tokens ·{" "}
                {formatUsd(hovered.spendUsd)}
              </span>
            ) : (
              <span>Hover any day to inspect turns, tokens, and spend</span>
            )}
          </div>

          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <span>Less</span>
            <span className="size-3 rounded-[2px] border border-border/50 bg-muted/50" />
            <span className="size-3 rounded-[2px] border border-emerald-500/30 bg-emerald-500/25" />
            <span className="size-3 rounded-[2px] border border-emerald-500/50 bg-emerald-500/50" />
            <span className="size-3 rounded-[2px] border border-emerald-500/70 bg-emerald-500/75" />
            <span className="size-3 rounded-[2px] border border-emerald-600 bg-emerald-500" />
            <span>More</span>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
