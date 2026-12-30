"use client";

import {
  AlertTriangle,
  ArrowUpRight,
  GitPullRequest,
  RefreshCw,
  Wrench,
  Zap,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { AdminAutomationsTelemetry } from "@/lib/db/admin-automations-telemetry";

function formatDuration(ms: number | null): string {
  if (ms == null) return "—";
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem === 0 ? `${m}m` : `${m}m ${rem}s`;
}

function StatusPill({ status }: { status: string }) {
  const tone =
    status === "succeeded" || status === "completed"
      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
      : status === "running" || status === "queued"
        ? "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400"
        : status === "failed" || status === "skipped_insufficient_credits"
          ? "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400"
          : "border-border bg-muted/60 text-muted-foreground";
  return (
    <span
      className={`inline-flex rounded border px-1.5 py-0.5 text-[10.5px] font-medium capitalize ${tone}`}
    >
      {status.replaceAll("_", " ")}
    </span>
  );
}

export function AdminAutomationsSection({
  windowParam = "7d",
}: {
  windowParam?: string;
}) {
  const [data, setData] = useState<AdminAutomationsTelemetry | null>(null);
  const [loading, setLoading] = useState(true);
  const [reconciling, setReconciling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/admin/telemetry/automations?window=${encodeURIComponent(windowParam)}`,
        { cache: "no-store" },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as AdminAutomationsTelemetry;
      setData(json);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Failed to load automations telemetry",
      );
    } finally {
      setLoading(false);
    }
  }, [windowParam]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleReconcile = useCallback(async () => {
    setReconciling(true);
    setNotice(null);
    setError(null);
    try {
      const res = await fetch("/api/admin/telemetry/automations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reconcile_schedulers" }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { reconciled?: number; held?: number };
      setNotice(
        typeof json.held === "number"
          ? `Re-kicked ${json.reconciled ?? 0}; held ${json.held} scheduler(s) pending safe recovery.`
          : `Re-kicked ${json.reconciled ?? 0}; held count unavailable.`,
      );
      await load();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to reconcile schedulers",
      );
    } finally {
      setReconciling(false);
    }
  }, [load]);

  const ov = data?.overview;

  return (
    <div className="space-y-5">
      {error ? (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs text-red-600 dark:text-red-400">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-600 dark:text-emerald-400">
          {notice}
        </div>
      ) : null}

      {/* KPI Grid */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-lg border border-border bg-card p-4">
          <div className="text-[11px] font-medium text-muted-foreground">
            Active automations
          </div>
          <div className="mt-1 text-2xl font-semibold tabular-nums text-foreground">
            {ov ? ov.activeAutomations : "—"}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            {ov
              ? `${ov.totalAutomations} total · ${ov.pausedAutomations} paused · ${ov.autoPausedAutomations} auto-paused`
              : "Loading..."}
          </div>
        </div>

        <div className="rounded-lg border border-border bg-card p-4">
          <div className="text-[11px] font-medium text-muted-foreground">
            Automation runs ({windowParam})
          </div>
          <div className="mt-1 text-2xl font-semibold tabular-nums text-foreground">
            {ov ? ov.totalAutomationRuns : "—"}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            {ov
              ? `${ov.automationSuccessRate}% success · $${ov.automationTotalCostUsd.toFixed(3)} spend`
              : "Loading..."}
          </div>
        </div>

        <div className="rounded-lg border border-border bg-card p-4">
          <div className="text-[11px] font-medium text-muted-foreground">
            PR reviews &amp; @entry mentions
          </div>
          <div className="mt-1 text-2xl font-semibold tabular-nums text-foreground">
            {ov ? ov.totalPrReviewRuns : "—"}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            {ov
              ? `${ov.prMentionRuns} @entry mentions · ${ov.prReviewSuccessRate}% ok · ${ov.enabledPrReviewRepos} repos`
              : "Loading..."}
          </div>
        </div>

        <div className="rounded-lg border border-border bg-card p-4">
          <div className="text-[11px] font-medium text-muted-foreground">
            Fix in Entry conversions
          </div>
          <div className="mt-1 text-2xl font-semibold tabular-nums text-foreground">
            {ov ? ov.prFixesTriggered : "—"}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            {ov
              ? `$${ov.prReviewTotalCostUsd.toFixed(3)} PR review spend · ${ov.overdueSchedulers} overdue`
              : "Loading..."}
          </div>
        </div>
      </div>

      {/* Overdue Scheduler Alert */}
      {ov && ov.overdueSchedulers > 0 ? (
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-4">
          <div className="flex items-center gap-2 text-xs text-amber-700 dark:text-amber-300">
            <AlertTriangle className="size-4 shrink-0" strokeWidth={1.7} />
            <span>
              <strong>{ov.overdueSchedulers}</strong> active automation
              scheduler(s) are more than 5 minutes past their scheduled tick.
            </span>
          </div>
          <button
            type="button"
            disabled={reconciling}
            onClick={() => void handleReconcile()}
            className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md bg-foreground px-3 text-xs font-medium text-background hover:opacity-90 disabled:opacity-50"
          >
            <Wrench className="size-3" strokeWidth={1.7} />
            <span>{reconciling ? "Checking..." : "Check schedulers"}</span>
          </button>
        </section>
      ) : null}

      {/* Recent Automation Runs */}
      <section className="space-y-3 rounded-lg border border-border bg-card p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Zap className="size-4 text-muted-foreground" strokeWidth={1.6} />
            <h2 className="text-sm font-medium text-foreground">
              Recent automation runs
            </h2>
          </div>
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground hover:bg-muted/60"
          >
            <RefreshCw
              className={`size-3.5 ${loading ? "animate-spin" : ""}`}
              strokeWidth={1.6}
            />
            <span>Refresh</span>
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-border text-[11px] text-muted-foreground">
              <tr>
                <th className="py-2 pr-3 font-medium">Automation</th>
                <th className="py-2 pr-3 font-medium">User</th>
                <th className="py-2 pr-3 font-medium">Mode</th>
                <th className="py-2 pr-3 font-medium">Status</th>
                <th className="py-2 pr-3 font-medium">Duration</th>
                <th className="py-2 pr-3 font-medium">Cost</th>
                <th className="py-2 text-right font-medium">Chat</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {(data?.recentAutomationRuns ?? []).map((r) => (
                <tr key={r.id}>
                  <td className="py-2 pr-3 font-medium text-foreground">
                    {r.automationName}
                  </td>
                  <td className="py-2 pr-3 text-muted-foreground">
                    {r.userEmail ?? "—"}
                  </td>
                  <td className="py-2 pr-3 text-muted-foreground">
                    {r.executionMode === "sandbox_free"
                      ? "Sandbox-free"
                      : "Sandbox"}
                  </td>
                  <td className="py-2 pr-3">
                    <StatusPill status={r.status} />
                  </td>
                  <td className="py-2 pr-3 tabular-nums text-muted-foreground">
                    {formatDuration(r.durationMs)}
                  </td>
                  <td className="py-2 pr-3 font-mono tabular-nums text-muted-foreground">
                    ${Number(r.costUsd).toFixed(4)}
                  </td>
                  <td className="py-2 text-right">
                    {r.chatId ? (
                      <Link
                        href={`/chats/${r.chatId}`}
                        className="inline-flex items-center gap-0.5 text-foreground hover:underline"
                      >
                        <span>Open</span>
                        <ArrowUpRight className="size-3" />
                      </Link>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              ))}
              {!loading && (data?.recentAutomationRuns ?? []).length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className="py-6 text-center text-muted-foreground"
                  >
                    No automation runs in this window.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </section>

      {/* Recent PR Review & @entry Bot Runs */}
      <section className="space-y-3 rounded-lg border border-border bg-card p-4">
        <div className="flex items-center gap-2">
          <GitPullRequest
            className="size-4 text-muted-foreground"
            strokeWidth={1.6}
          />
          <h2 className="text-sm font-medium text-foreground">
            Recent PR reviews &amp; @entry bot runs
          </h2>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-border text-[11px] text-muted-foreground">
              <tr>
                <th className="py-2 pr-3 font-medium">Repo / PR</th>
                <th className="py-2 pr-3 font-medium">Trigger</th>
                <th className="py-2 pr-3 font-medium">Status</th>
                <th className="py-2 pr-3 font-medium">Findings</th>
                <th className="py-2 pr-3 font-medium">Fix clicked</th>
                <th className="py-2 pr-3 font-medium">Cost</th>
                <th className="py-2 text-right font-medium">Chat</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {(data?.recentPrReviewRuns ?? []).map((r) => (
                <tr key={r.id}>
                  <td className="py-2 pr-3 font-mono text-foreground">
                    {r.repoOwner}/{r.repoName}#{r.prNumber}
                  </td>
                  <td className="py-2 pr-3 text-muted-foreground">
                    {r.triggerType.replaceAll("_", " ")}
                  </td>
                  <td className="py-2 pr-3">
                    <StatusPill status={r.status} />
                  </td>
                  <td className="py-2 pr-3 tabular-nums text-muted-foreground">
                    {r.findingsCount}
                  </td>
                  <td className="py-2 pr-3 text-muted-foreground">
                    {r.fixTriggeredAt ? "Yes" : "No"}
                  </td>
                  <td className="py-2 pr-3 font-mono tabular-nums text-muted-foreground">
                    ${Number(r.costUsd).toFixed(4)}
                  </td>
                  <td className="py-2 text-right">
                    {r.chatId ? (
                      <Link
                        href={`/chats/${r.chatId}`}
                        className="inline-flex items-center gap-0.5 text-foreground hover:underline"
                      >
                        <span>Open</span>
                        <ArrowUpRight className="size-3" />
                      </Link>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              ))}
              {!loading && (data?.recentPrReviewRuns ?? []).length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className="py-6 text-center text-muted-foreground"
                  >
                    No PR review or @entry bot runs in this window.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
