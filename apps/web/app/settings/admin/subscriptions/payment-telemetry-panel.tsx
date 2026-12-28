"use client";

import type {
  AdminPaymentTelemetry,
  PaymentBreakdownRow,
} from "@/lib/admin/payment-telemetry";

function formatUsd(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function BreakdownCard({
  title,
  subtitle,
  rows,
}: {
  title: string;
  subtitle: string;
  rows: PaymentBreakdownRow[];
}) {
  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <h3 className="text-sm font-medium text-foreground">{title}</h3>
      <p className="mt-0.5 text-xs text-muted-foreground">{subtitle}</p>
      {rows.length === 0 ? (
        <p className="mt-4 text-xs text-muted-foreground">No payments yet</p>
      ) : (
        <div className="mt-4 space-y-3">
          {rows.map((row) => (
            <div key={row.key} className="space-y-1">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-foreground">{row.label}</span>
                <span className="font-mono tabular-nums text-muted-foreground">
                  {row.count} · {row.sharePct}% · {formatUsd(row.usdCents)}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-foreground/75"
                  style={{ width: `${Math.max(4, row.sharePct)}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function AdminPaymentTelemetryPanel({
  telemetry,
}: {
  telemetry: AdminPaymentTelemetry;
}) {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <BreakdownCard
          title="By currency"
          subtitle="Share of payment records by billed currency"
          rows={telemetry.byCurrency}
        />
        <BreakdownCard
          title="By payment method"
          subtitle="Bank transfer, card, and USSD channels"
          rows={telemetry.byMethod}
        />
        <BreakdownCard
          title="By purchase type"
          subtitle="Passes, top-ups, and legacy classifications"
          rows={telemetry.byKind}
        />
      </div>

      <section className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div>
            <h3 className="text-sm font-medium text-foreground">
              Recent payment records
            </h3>
            <p className="text-xs text-muted-foreground">
              {telemetry.totalPayments.toLocaleString("en-US")} records (up to
              200) · {formatUsd(telemetry.totalUsdCents)} reported · test/live
              unverified
            </p>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-border bg-muted/30 text-muted-foreground">
              <tr>
                <th className="px-4 py-2.5 font-medium">User</th>
                <th className="px-4 py-2.5 font-medium">Type</th>
                <th className="px-4 py-2.5 font-medium">Currency</th>
                <th className="px-4 py-2.5 font-medium">Method</th>
                <th className="px-4 py-2.5 font-medium text-right">Amount</th>
                <th className="px-4 py-2.5 font-medium text-right">Date</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/70">
              {telemetry.recentPayments.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="px-4 py-8 text-center text-muted-foreground"
                  >
                    No payment records yet
                  </td>
                </tr>
              ) : (
                telemetry.recentPayments.map((row) => (
                  <tr key={row.id} className="hover:bg-muted/20">
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-foreground">
                        {row.username ?? row.userId ?? "Unknown"}
                      </div>
                      {row.email ? (
                        <div className="text-[11px] text-muted-foreground">
                          {row.email}
                        </div>
                      ) : null}
                    </td>
                    <td className="px-4 py-2.5 text-muted-foreground">
                      {row.kind === "topup"
                        ? "Credit top-up"
                        : row.planId
                          ? row.planId.replaceAll("_", " ")
                          : row.kind}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-foreground">
                      {row.currency}
                    </td>
                    <td className="px-4 py-2.5 text-muted-foreground">
                      {row.paymentMethod.replaceAll("_", " ")}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-foreground">
                      {row.paidAmount
                        ? `${row.currency} ${row.paidAmount}`
                        : formatUsd(row.usdCents)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                      {formatDate(row.createdAt)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
