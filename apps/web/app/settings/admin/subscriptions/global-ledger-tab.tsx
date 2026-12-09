"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { Download, Search } from "lucide-react";
import type { AdminGlobalLedgerRow } from "@/lib/admin/subscriptions";

function formatSignedUsd(cents: number): string {
  const neg = cents < 0;
  const absUsd = Math.abs(cents) / 100;
  return `${neg ? "-" : "+"}$${absUsd.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatUsd(cents: number): string {
  const usd = cents / 100;
  return `$${usd.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const TX_TYPE_LABELS: Record<AdminGlobalLedgerRow["type"], string> = {
  topup: "Top-up",
  subscription_grant: "Plan grant",
  signup_trial: "Trial grant",
  usage_debit: "Usage debit",
  sandbox_overflow: "Sandbox overflow",
  grant_expiry: "Expiry",
  refund: "Refund",
  admin_adjustment: "Admin adj.",
};

const TYPE_FILTERS: Array<{
  id: "all" | AdminGlobalLedgerRow["type"];
  label: string;
}> = [
  { id: "all", label: "All" },
  { id: "topup", label: "Top-ups" },
  { id: "subscription_grant", label: "Plan grants" },
  { id: "usage_debit", label: "Debits" },
  { id: "sandbox_overflow", label: "Sandbox overflow" },
  { id: "admin_adjustment", label: "Admin" },
  { id: "grant_expiry", label: "Expired" },
  { id: "refund", label: "Refunds" },
];

export function AdminGlobalLedgerTab({
  transactions,
}: {
  transactions: AdminGlobalLedgerRow[];
}) {
  const [typeFilter, setTypeFilter] = useState<
    "all" | AdminGlobalLedgerRow["type"]
  >("all");
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return transactions.filter((tx) => {
      if (typeFilter !== "all" && tx.type !== typeFilter) return false;
      if (!q) return true;
      return (
        tx.username.toLowerCase().includes(q) ||
        (tx.email?.toLowerCase().includes(q) ?? false) ||
        (tx.description?.toLowerCase().includes(q) ?? false) ||
        (tx.modelId?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [transactions, typeFilter, query]);

  function handleExportCsv() {
    const header =
      "created_at,username,email,type,amount_usd,balance_after_usd,model_id,description";
    const rows = filtered.map((tx) =>
      [
        tx.createdAt,
        JSON.stringify(tx.username),
        JSON.stringify(tx.email ?? ""),
        tx.type,
        (tx.amountCents / 100).toFixed(2),
        (tx.balanceAfterCents / 100).toFixed(2),
        JSON.stringify(tx.modelId ?? ""),
        JSON.stringify(tx.description ?? ""),
      ].join(","),
    );
    const blob = new Blob([[header, ...rows].join("\n")], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `billing-ledger-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex flex-col gap-3 border-b border-border px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-sm font-medium text-foreground">
            Platform billing ledger
          </h2>
          <p className="text-xs text-muted-foreground">
            Most recent {transactions.length.toLocaleString("en-US")} credit
            grants, top-ups, debits, and manual adjustments across all accounts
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
              placeholder="Search user, model, note"
              aria-label="Search billing ledger"
              className="h-8 w-48 rounded-md border border-border bg-background pr-2.5 pl-8 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
          </div>

          <button
            type="button"
            onClick={handleExportCsv}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted"
          >
            <Download className="size-3.5" strokeWidth={1.5} />
            Export CSV
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1 border-b border-border/70 bg-muted/15 px-4 py-2 text-xs">
        {TYPE_FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            onClick={() => setTypeFilter(f.id)}
            className={`rounded-md px-2.5 py-1 font-medium transition-colors duration-150 ${
              typeFilter === f.id
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[680px] text-left text-xs">
          <thead className="border-b border-border bg-muted/30 text-muted-foreground">
            <tr>
              <th className="px-4 py-2.5 font-medium">When</th>
              <th className="px-4 py-2.5 font-medium">User</th>
              <th className="px-4 py-2.5 font-medium">Type</th>
              <th className="px-4 py-2.5 text-right font-medium">Amount</th>
              <th className="px-4 py-2.5 text-right font-medium">Balance</th>
              <th className="px-4 py-2.5 font-medium">Details</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/70">
            {filtered.length === 0 ? (
              <tr>
                <td
                  colSpan={6}
                  className="px-4 py-8 text-center text-xs text-muted-foreground"
                >
                  No ledger transactions match this filter
                </td>
              </tr>
            ) : (
              filtered.map((tx) => (
                <tr
                  key={tx.id}
                  className="transition-colors duration-150 hover:bg-muted/20"
                >
                  <td className="px-4 py-2.5 font-mono tabular-nums text-muted-foreground">
                    {formatDateTime(tx.createdAt)}
                  </td>
                  <td className="px-4 py-2.5">
                    <Link
                      href={`/settings/admin/users/${tx.userId}`}
                      className="font-medium text-foreground hover:underline"
                    >
                      {tx.username}
                    </Link>
                    {tx.email ? (
                      <div className="text-[11px] text-muted-foreground">
                        {tx.email}
                      </div>
                    ) : null}
                  </td>
                  <td className="px-4 py-2.5">
                    <span className="inline-flex items-center rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                      {TX_TYPE_LABELS[tx.type] ?? tx.type}
                    </span>
                  </td>
                  <td
                    className={`px-4 py-2.5 text-right font-mono font-medium tabular-nums ${
                      tx.amountCents > 0
                        ? "text-emerald-600 dark:text-emerald-400"
                        : "text-foreground"
                    }`}
                  >
                    {formatSignedUsd(tx.amountCents)}
                  </td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                    {formatUsd(tx.balanceAfterCents)}
                  </td>
                  <td className="max-w-[260px] px-4 py-2.5 text-muted-foreground">
                    <div className="truncate">
                      {tx.description ?? tx.billingReference ?? "—"}
                    </div>
                    {tx.modelId ? (
                      <div className="truncate font-mono text-[11px]">
                        {tx.modelId}
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
