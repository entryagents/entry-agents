"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { ArrowDownWideNarrow, Download, Search } from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { AdminPaymentTelemetry } from "@/lib/admin/payment-telemetry";
import type { AdminSubscriptionOverview } from "@/lib/admin/subscriptions";
import type { AdminDeepAnalytics } from "@/lib/db/admin-deep-analytics";
import { AdminEconomicsPanel } from "../components/admin-economics-panel";
import { AdminGlobalLedgerTab } from "./global-ledger-tab";
import { AdminPaymentTelemetryPanel } from "./payment-telemetry-panel";

function formatUsd(cents: number): string {
  const usd = cents / 100;
  return `$${usd.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatShortDate(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

type SubscriberSortKey = "default" | "balance" | "spend30d" | "msgs24h";

export function AdminSubscriptionsTabs({
  overview,
  initialEconomics,
  paymentTelemetry,
}: {
  overview: AdminSubscriptionOverview;
  initialEconomics: AdminDeepAnalytics["economics"];
  paymentTelemetry: AdminPaymentTelemetry;
}) {
  const [query, setQuery] = useState("");
  const [planFilter, setPlanFilter] = useState<string>("all");
  const [sortBy, setSortBy] = useState<SubscriberSortKey>("default");

  const filteredSubscribers = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = overview.subscribers.filter((sub) => {
      if (planFilter !== "all" && sub.planId !== planFilter) return false;
      if (!q) return true;
      return (
        sub.username.toLowerCase().includes(q) ||
        (sub.email?.toLowerCase().includes(q) ?? false) ||
        (sub.subscriptionCode?.toLowerCase().includes(q) ?? false)
      );
    });
    if (sortBy === "balance") {
      return [...list].sort(
        (a, b) => b.creditBalanceCents - a.creditBalanceCents,
      );
    }
    if (sortBy === "spend30d") {
      return [...list].sort((a, b) => b.spend30dCents - a.spend30dCents);
    }
    if (sortBy === "msgs24h") {
      return [...list].sort((a, b) => b.dailyMessages24h - a.dailyMessages24h);
    }
    return list;
  }, [overview.subscribers, query, planFilter, sortBy]);

  function handleExportSubscribersCsv() {
    const header =
      "username,email,plan,balance_usd,grant_usd,msgs_24h,spend_5h_usd,spend_7d_usd,spend_30d_usd,recorded_period_end,sandbox_vcpus";
    const rows = filteredSubscribers.map((sub) =>
      [
        JSON.stringify(sub.username),
        JSON.stringify(sub.email ?? ""),
        sub.planName,
        (sub.creditBalanceCents / 100).toFixed(2),
        (sub.subscriptionGrantCents / 100).toFixed(2),
        sub.dailyMessages24h,
        (sub.spend5hCents / 100).toFixed(2),
        (sub.spend7dCents / 100).toFixed(2),
        (sub.spend30dCents / 100).toFixed(2),
        sub.recordedPeriodEndAt ?? "",
        sub.sandboxVcpus,
      ].join(","),
    );
    const blob = new Blob([[header, ...rows].join("\n")], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `subscribers-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <Tabs defaultValue="payments" className="space-y-4">
      <TabsList className="h-auto w-full flex-wrap justify-start gap-1 rounded-lg border border-border/80 bg-muted/25 p-1">
        <TabsTrigger value="payments" className="text-xs">
          How users pay (
          {paymentTelemetry.totalPayments.toLocaleString("en-US")})
        </TabsTrigger>
        <TabsTrigger value="economics" className="text-xs">
          Credit flow &amp; lots
        </TabsTrigger>
        <TabsTrigger value="subscribers" className="text-xs">
          Subscribers ({overview.subscribers.length.toLocaleString("en-US")})
        </TabsTrigger>
        <TabsTrigger value="ledger" className="text-xs">
          Billing ledger (
          {overview.recentTransactions.length.toLocaleString("en-US")})
        </TabsTrigger>
      </TabsList>

      <TabsContent value="payments" className="space-y-4">
        <AdminPaymentTelemetryPanel telemetry={paymentTelemetry} />
      </TabsContent>

      <TabsContent value="economics" className="space-y-4">
        <AdminEconomicsPanel initialEconomics={initialEconomics} />
      </TabsContent>

      <TabsContent value="subscribers" className="space-y-4">
        <section className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex flex-col gap-3 border-b border-border px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="text-sm font-medium text-foreground">
                Subscriptions &amp; usage
              </h2>
              <p className="text-xs text-muted-foreground">
                Plan tiers, credit balances, usage and recorded period ends.
                Period ends are not scheduled charges.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                  strokeWidth={1.5}
                />
                <input
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Filter user or email"
                  aria-label="Filter subscribers"
                  className="h-8 w-44 rounded-md border border-border bg-background pr-2.5 pl-8 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                />
              </div>

              <div className="flex items-center gap-1 rounded-md border border-border/80 bg-muted/20 p-0.5 text-xs">
                {(["all", "entry", "plus", "free"] as const).map((tier) => (
                  <button
                    key={tier}
                    type="button"
                    onClick={() => setPlanFilter(tier)}
                    className={`rounded px-2 py-1 font-medium transition-colors duration-150 ${
                      planFilter === tier
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {tier === "all"
                      ? "All"
                      : tier === "entry"
                        ? "Builder"
                        : tier === "plus"
                          ? "Plus"
                          : "Free"}
                  </button>
                ))}
              </div>

              <div className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2">
                <ArrowDownWideNarrow
                  className="size-3.5 text-muted-foreground"
                  strokeWidth={1.5}
                />
                <select
                  aria-label="Sort subscribers"
                  value={sortBy}
                  onChange={(e) =>
                    setSortBy(e.target.value as SubscriberSortKey)
                  }
                  className="h-8 bg-transparent text-xs font-medium text-foreground focus-visible:outline-none"
                >
                  <option value="default">Plan &amp; spend</option>
                  <option value="balance">Highest balance</option>
                  <option value="spend30d">Highest 30d spend</option>
                  <option value="msgs24h">Most 24h msgs</option>
                </select>
              </div>

              <button
                type="button"
                onClick={handleExportSubscribersCsv}
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted"
              >
                <Download className="size-3.5" strokeWidth={1.5} />
                CSV
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-xs">
              <thead className="border-b border-border bg-muted/30 text-muted-foreground">
                <tr>
                  <th className="px-4 py-2.5 font-medium">User</th>
                  <th className="px-4 py-2.5 font-medium">Plan</th>
                  <th className="px-4 py-2.5 font-medium">
                    Recorded balance / grant
                  </th>
                  <th className="px-4 py-2.5 font-medium">24h Msgs</th>
                  <th className="px-4 py-2.5 font-medium">
                    Spend (5h / 7d / 30d)
                  </th>
                  <th className="px-4 py-2.5 font-medium">
                    Recorded period end
                  </th>
                  <th className="px-4 py-2.5 font-medium">Sandbox</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/70">
                {filteredSubscribers.length === 0 ? (
                  <tr>
                    <td
                      colSpan={7}
                      className="px-4 py-6 text-center text-xs text-muted-foreground"
                    >
                      No subscribers match the current filter
                    </td>
                  </tr>
                ) : (
                  filteredSubscribers.map((sub) => (
                    <tr
                      key={sub.id}
                      className="transition-colors duration-150 hover:bg-muted/20"
                    >
                      <td className="px-4 py-2.5">
                        <Link
                          href={`/settings/admin/users/${sub.id}`}
                          className="font-medium text-foreground hover:underline"
                        >
                          {sub.username}
                        </Link>
                        {sub.email && (
                          <div className="text-xs text-muted-foreground">
                            {sub.email}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-2.5 font-mono tabular-nums">
                        <span className="inline-flex items-center rounded border border-border bg-muted/40 px-1.5 py-0.5 text-xs font-medium text-foreground">
                          {sub.planName}
                        </span>
                        {sub.passExpired && (
                          <div className="mt-0.5 text-xs text-muted-foreground">
                            {sub.isAdmin
                              ? "Pass ended · Admin access"
                              : "Pass ended"}
                          </div>
                        )}
                        {sub.subscriptionCode && (
                          <div className="mt-0.5 text-xs text-muted-foreground">
                            {sub.subscriptionCode.slice(0, 14)}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-2.5 font-mono tabular-nums">
                        <div className="text-foreground">
                          {formatUsd(sub.creditBalanceCents)}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          grant {formatUsd(sub.subscriptionGrantCents)}
                        </div>
                      </td>
                      <td className="px-4 py-2.5 font-mono tabular-nums">
                        {sub.planId === "free" ? (
                          <span
                            className={
                              sub.dailyMessages24h >= 5
                                ? "font-medium text-amber-600 dark:text-amber-400"
                                : "text-foreground"
                            }
                          >
                            {sub.dailyMessages24h.toLocaleString("en-US")} / 5
                          </span>
                        ) : (
                          <span className="text-muted-foreground">
                            {sub.dailyMessages24h.toLocaleString("en-US")}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 font-mono tabular-nums text-muted-foreground">
                        {formatUsd(sub.spend5hCents)} /{" "}
                        {formatUsd(sub.spend7dCents)} /{" "}
                        {formatUsd(sub.spend30dCents)}
                      </td>
                      <td className="px-4 py-2.5 font-mono tabular-nums text-muted-foreground">
                        {formatShortDate(sub.recordedPeriodEndAt)}
                      </td>
                      <td className="px-4 py-2.5 font-mono tabular-nums text-muted-foreground">
                        <span>{sub.sandboxVcpus} vCPU</span>
                        {sub.activeSessions > 0 && (
                          <span className="ml-1.5 text-emerald-600 dark:text-emerald-400">
                            · {sub.activeSessions.toLocaleString("en-US")}{" "}
                            active
                          </span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </TabsContent>

      <TabsContent value="ledger" className="space-y-4">
        <AdminGlobalLedgerTab transactions={overview.recentTransactions} />
      </TabsContent>
    </Tabs>
  );
}
