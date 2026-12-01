"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  Bug,
  CreditCard,
  Download,
  Mail,
  MessageSquare,
  Pause,
  Play,
  RefreshCw,
  UserPlus,
} from "lucide-react";
import type {
  AdminLiveFeedEvent,
  AdminLiveFeedPayload,
  LiveFeedCategory,
} from "@/lib/db/admin-live-feed";

function formatRelative(iso: string): string {
  const diffSec = Math.max(
    0,
    Math.round((Date.now() - new Date(iso).getTime()) / 1000),
  );
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

const CATEGORY_META: Record<
  LiveFeedCategory,
  { label: string; icon: typeof Activity }
> = {
  signup: { label: "Signups", icon: UserPlus },
  billing: { label: "Billing", icon: CreditCard },
  run: { label: "Runs", icon: Activity },
  email: { label: "Emails", icon: Mail },
  feedback: { label: "Feedback", icon: MessageSquare },
  client_error: { label: "JS errors", icon: Bug },
};

function severityDotClass(sev: AdminLiveFeedEvent["severity"]): string {
  if (sev === "error") return "bg-destructive";
  if (sev === "warning") return "bg-amber-500";
  if (sev === "success") return "bg-emerald-500";
  return "bg-muted-foreground/60";
}

export function AdminLiveFeedPanel() {
  const [data, setData] = useState<AdminLiveFeedPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [paused, setPaused] = useState(false);
  const [filter, setFilter] = useState<"all" | LiveFeedCategory>("all");

  const loadFeed = useCallback(async (silent = false) => {
    if (!silent) setRefreshing(true);
    try {
      const res = await fetch("/api/admin/live-feed", { cache: "no-store" });
      if (res.ok) {
        const json = (await res.json()) as AdminLiveFeedPayload;
        setData(json);
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadFeed(true);
    if (paused) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void loadFeed(true);
      }
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [loadFeed, paused]);

  const events = (data?.events ?? []).filter(
    (ev) => filter === "all" || ev.category === filter,
  );

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div>
          <h3 className="text-sm font-medium text-foreground">
            Unified platform activity stream
          </h3>
          <p className="text-xs text-muted-foreground">
            Live chronological feed of signups, billing, runs, emails, feedback,
            and browser errors
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setPaused((p) => !p)}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted"
          >
            {paused ? (
              <>
                <Play className="size-3.5" strokeWidth={1.5} />
                Paused
              </>
            ) : (
              <>
                <Pause className="size-3.5" strokeWidth={1.5} />
                Live 15s
              </>
            )}
          </button>
          {events.length > 0 ? (
            <button
              type="button"
              onClick={() => {
                const header = [
                  "timestamp",
                  "category",
                  "severity",
                  "title",
                  "detail",
                  "user_id",
                  "user_label",
                ];
                const csvRows = [
                  header.join(","),
                  ...events.map((ev) =>
                    [
                      ev.createdAt,
                      ev.category,
                      ev.severity,
                      JSON.stringify(ev.title),
                      JSON.stringify(ev.detail ?? ""),
                      ev.userId ?? "",
                      JSON.stringify(ev.userLabel ?? ""),
                    ].join(","),
                  ),
                ];
                const blob = new Blob([csvRows.join("\n")], {
                  type: "text/csv;charset=utf-8",
                });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `entry-live-feed-${new Date().toISOString().slice(0, 10)}.csv`;
                a.click();
                URL.revokeObjectURL(url);
              }}
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted"
            >
              <Download className="size-3.5" strokeWidth={1.5} />
              Export CSV
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void loadFeed(false)}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted disabled:opacity-50"
          >
            <RefreshCw
              className={`size-3.5 ${refreshing ? "animate-spin" : ""}`}
              strokeWidth={1.5}
            />
            Refresh
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1 border-b border-border/70 bg-muted/15 px-4 py-2 text-xs">
        <button
          type="button"
          onClick={() => setFilter("all")}
          className={`rounded-md px-2.5 py-1 font-medium transition-colors duration-150 ${
            filter === "all"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          All ({(data?.events.length ?? 0).toLocaleString("en-US")})
        </button>
        {(Object.keys(CATEGORY_META) as LiveFeedCategory[]).map((cat) => (
          <button
            key={cat}
            type="button"
            onClick={() => setFilter(cat)}
            className={`rounded-md px-2.5 py-1 font-medium transition-colors duration-150 ${
              filter === cat
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {CATEGORY_META[cat].label} (
            {(data?.countsByCategory[cat] ?? 0).toLocaleString("en-US")})
          </button>
        ))}
      </div>

      {loading && !data ? (
        <div className="space-y-2 p-4">
          {Array.from({ length: 6 }).map((_, idx) => (
            <div key={idx} className="h-10 rounded-lg bg-muted/40" />
          ))}
        </div>
      ) : events.length === 0 ? (
        <div className="p-8 text-center text-xs text-muted-foreground">
          No platform events match this category
        </div>
      ) : (
        <div className="max-h-[560px] divide-y divide-border/60 overflow-y-auto">
          {events.map((ev) => {
            const Icon = CATEGORY_META[ev.category].icon;
            return (
              <div
                key={ev.id}
                className="flex items-start justify-between gap-3 px-4 py-2.5 text-xs transition-colors duration-150 hover:bg-muted/20"
              >
                <div className="flex min-w-0 items-start gap-2.5">
                  <span
                    className={`mt-1.5 size-2 shrink-0 rounded-full ${severityDotClass(ev.severity)}`}
                  />
                  <Icon
                    className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                    strokeWidth={1.5}
                  />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="font-medium text-foreground">
                        {ev.title}
                      </span>
                      {ev.userId ? (
                        <Link
                          href={`/settings/admin/users/${ev.userId}`}
                          className="font-mono text-[11px] text-muted-foreground hover:text-foreground hover:underline"
                        >
                          @{ev.userLabel ?? ev.userId.slice(0, 8)}
                        </Link>
                      ) : ev.userLabel ? (
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {ev.userLabel}
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-0.5 truncate text-muted-foreground">
                      {ev.detail}
                    </p>
                  </div>
                </div>
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                  {formatRelative(ev.createdAt)}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
