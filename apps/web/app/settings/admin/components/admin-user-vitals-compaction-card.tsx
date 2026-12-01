"use client";

import { Gauge, Layers } from "lucide-react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type { AdminUserDeepTelemetry } from "@/lib/db/admin-user-deep-telemetry";

function formatCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function formatShortDate(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function UserVitalsAndCompactionCard({
  deep,
}: {
  deep: AdminUserDeepTelemetry;
}) {
  const vitals = deep.userWebVitals;
  const compactions = deep.compactionHistory ?? [];

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {/* Per-user Real User Monitoring (Web Vitals) */}
      <Card className="rounded-xl border-border/70">
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Gauge
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              <CardTitle className="text-base font-medium">
                Client performance (RUM)
              </CardTitle>
            </div>
            <span className="font-mono text-xs tabular-nums text-muted-foreground">
              {formatCount(vitals.samples)} samples
            </span>
          </div>
          <CardDescription className="text-xs">
            Average browser Core Web Vitals and page dwell time for this user
          </CardDescription>
        </CardHeader>
        <CardContent>
          {vitals.samples === 0 ? (
            <p className="py-4 text-xs text-muted-foreground">
              No Web Vitals samples captured from this account yet
            </p>
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <div className="rounded-lg border border-border/70 bg-muted/20 p-3">
                <p className="text-[11px] text-muted-foreground">TTFB</p>
                <p className="mt-1 font-mono text-base font-medium tabular-nums text-foreground">
                  {vitals.avgTtfbMs !== null
                    ? `${formatCount(vitals.avgTtfbMs)}ms`
                    : "—"}
                </p>
              </div>
              <div className="rounded-lg border border-border/70 bg-muted/20 p-3">
                <p className="text-[11px] text-muted-foreground">FCP</p>
                <p className="mt-1 font-mono text-base font-medium tabular-nums text-foreground">
                  {vitals.avgFcpMs !== null
                    ? `${formatCount(vitals.avgFcpMs)}ms`
                    : "—"}
                </p>
              </div>
              <div className="rounded-lg border border-border/70 bg-muted/20 p-3">
                <p className="text-[11px] text-muted-foreground">LCP</p>
                <p className="mt-1 font-mono text-base font-medium tabular-nums text-foreground">
                  {vitals.avgLcpMs !== null
                    ? `${formatCount(vitals.avgLcpMs)}ms`
                    : "—"}
                </p>
              </div>
              <div className="rounded-lg border border-border/70 bg-muted/20 p-3">
                <p className="text-[11px] text-muted-foreground">CLS</p>
                <p className="mt-1 font-mono text-base font-medium tabular-nums text-foreground">
                  {vitals.avgCls !== null ? vitals.avgCls.toFixed(3) : "—"}
                </p>
              </div>
              <div className="rounded-lg border border-border/70 bg-muted/20 p-3">
                <p className="text-[11px] text-muted-foreground">INP</p>
                <p className="mt-1 font-mono text-base font-medium tabular-nums text-foreground">
                  {vitals.avgInpMs !== null
                    ? `${formatCount(vitals.avgInpMs)}ms`
                    : "—"}
                </p>
              </div>
              <div className="rounded-lg border border-border/70 bg-muted/20 p-3">
                <p className="text-[11px] text-muted-foreground">Avg dwell</p>
                <p className="mt-1 font-mono text-base font-medium tabular-nums text-foreground">
                  {vitals.avgDwellSec !== null
                    ? `${formatCount(vitals.avgDwellSec)}s`
                    : "—"}
                </p>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Per-user Context Compaction History */}
      <Card className="rounded-xl border-border/70">
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Layers
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              <CardTitle className="text-base font-medium">
                Context compaction history ({formatCount(compactions.length)})
              </CardTitle>
            </div>
          </div>
          <CardDescription className="text-xs">
            Recent automatic context window compactions and tokens reclaimed
          </CardDescription>
        </CardHeader>
        <CardContent>
          {compactions.length === 0 ? (
            <p className="py-4 text-xs text-muted-foreground">
              No context compaction events recorded for this account
            </p>
          ) : (
            <div className="max-h-56 space-y-2 overflow-y-auto">
              {compactions.map((c) => (
                <div
                  key={c.id}
                  className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <p className="truncate font-mono font-medium text-foreground">
                      {c.modelId ?? "unknown"}
                    </p>
                    <p className="font-mono text-[11px] tabular-nums text-muted-foreground">
                      {formatCount(c.preCompactTokens)} →{" "}
                      <span className="text-emerald-600 dark:text-emerald-400">
                        {formatCount(c.postCompactTokens)}
                      </span>{" "}
                      ({c.savingsPct.toFixed(1)}% saved ·{" "}
                      {formatCount(c.compactedToolCalls)} tools)
                    </p>
                  </div>
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                    {formatShortDate(c.createdAt)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
