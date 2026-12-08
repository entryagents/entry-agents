"use client";

import { ChevronLeft, ExternalLink } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { formatUsdCents } from "@/lib/format-usd";

interface BillingUsageSummary {
  plan?: string;
  planName?: string;
  creditBalanceCents?: number;
  creditGrantCents?: number;
  purchasedCreditCents?: number;
  usageWindows?: {
    fiveHourUsedCents?: number;
    fiveHourLimitCents?: number;
    weeklyUsedCents?: number;
    weeklyLimitCents?: number;
  } | null;
}

function UsageRing({ percentLeft }: { percentLeft: number }) {
  const clamped = Math.max(0, Math.min(100, percentLeft));
  const r = 7;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - clamped / 100);
  const strokeClass =
    clamped <= 15
      ? "stroke-red-500"
      : clamped <= 35
        ? "stroke-amber-500"
        : "stroke-emerald-600 dark:stroke-emerald-500";

  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 18 18"
      className="shrink-0 -rotate-90"
      aria-hidden="true"
    >
      <circle
        cx="9"
        cy="9"
        r={r}
        fill="none"
        strokeWidth="2"
        className="stroke-border"
      />
      <circle
        cx="9"
        cy="9"
        r={r}
        fill="none"
        strokeWidth="2"
        strokeDasharray={c}
        strokeDashoffset={offset}
        strokeLinecap="round"
        className={strokeClass}
      />
    </svg>
  );
}

export function ModelSelectorUsageView({
  onBack,
  contextUsageSlot,
}: {
  onBack: () => void;
  contextUsageSlot?: React.ReactNode;
}) {
  const [data, setData] = useState<BillingUsageSummary | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    fetch("/api/billing/me", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: BillingUsageSummary | null) => {
        if (active) setData(json);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const creditBalance = data?.creditBalanceCents ?? 0;
  const creditGrant = data?.creditGrantCents ?? 0;
  const extraCredits = data?.purchasedCreditCents ?? 0;
  const planLeftPct =
    creditGrant > 0
      ? Math.round((Math.min(creditBalance, creditGrant) / creditGrant) * 100)
      : creditBalance > 0
        ? 100
        : 0;

  const fiveHourLimit = data?.usageWindows?.fiveHourLimitCents ?? 0;
  const fiveHourUsed = data?.usageWindows?.fiveHourUsedCents ?? 0;
  const fiveHourLeftPct =
    fiveHourLimit > 0
      ? Math.max(
          0,
          Math.round(((fiveHourLimit - fiveHourUsed) / fiveHourLimit) * 100),
        )
      : null;

  const weeklyLimit = data?.usageWindows?.weeklyLimitCents ?? 0;
  const weeklyUsed = data?.usageWindows?.weeklyUsedCents ?? 0;
  const weeklyLeftPct =
    weeklyLimit > 0
      ? Math.max(
          0,
          Math.round(((weeklyLimit - weeklyUsed) / weeklyLimit) * 100),
        )
      : null;

  return (
    <div className="p-2">
      <button
        type="button"
        onClick={onBack}
        className="flex w-full items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/60 cursor-pointer"
      >
        <ChevronLeft
          className="size-3.5 text-muted-foreground"
          strokeWidth={1.75}
        />
        <span>Usage</span>
      </button>

      <div className="mt-2 space-y-3 px-1.5 pb-1 text-xs">
        {loading ? (
          <div className="py-4 text-center text-muted-foreground">
            Loading usage...
          </div>
        ) : (
          <>
            <div className="space-y-2">
              <div className="font-medium text-foreground">
                {data?.planName ?? "Current plan"}
              </div>

              <div className="flex items-center justify-between gap-2">
                <div className="text-muted-foreground">
                  <div>Credit balance</div>
                  <div className="font-mono text-[11px] tabular-nums">
                    {formatUsdCents(creditBalance)}
                    {creditGrant > 0 ? ` / ${formatUsdCents(creditGrant)}` : ""}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 tabular-nums text-foreground">
                  <span>{planLeftPct}% left</span>
                  <UsageRing percentLeft={planLeftPct} />
                </div>
              </div>

              {fiveHourLeftPct !== null && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">5h limit</span>
                  <div className="flex items-center gap-1.5 tabular-nums text-foreground">
                    <span>{fiveHourLeftPct}% left</span>
                    <UsageRing percentLeft={fiveHourLeftPct} />
                  </div>
                </div>
              )}

              {weeklyLeftPct !== null && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">Weekly limit</span>
                  <div className="flex items-center gap-1.5 tabular-nums text-foreground">
                    <span>{weeklyLeftPct}% left</span>
                    <UsageRing percentLeft={weeklyLeftPct} />
                  </div>
                </div>
              )}

              {extraCredits > 0 && (
                <div className="flex items-center justify-between gap-2 pt-0.5 text-muted-foreground">
                  <span>Extra credits</span>
                  <span className="font-mono tabular-nums text-foreground">
                    {formatUsdCents(extraCredits)}
                  </span>
                </div>
              )}
            </div>

            {contextUsageSlot ? (
              <div className="flex items-center justify-between border-t border-border/60 pt-2">
                <span className="text-muted-foreground">Chat context</span>
                <div>{contextUsageSlot}</div>
              </div>
            ) : null}

            <div className="border-t border-border/60 pt-2">
              <Link
                href="/settings/usage"
                className="flex items-center justify-between rounded-md px-1 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
              >
                <span>Open full usage &amp; billing</span>
                <ExternalLink className="size-3" strokeWidth={1.5} />
              </Link>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
