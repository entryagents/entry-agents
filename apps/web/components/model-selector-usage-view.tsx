"use client";

import { ChevronLeft, ExternalLink } from "lucide-react";
import Link from "next/link";
import {
  formatExpirationDate,
  useBillingMe,
} from "@/components/sidebar-billing-widget";
import { formatUsdCents } from "@/lib/format-usd";
import { cn } from "@/lib/utils";

function getUsageWindowPercent(usedCents: number, limitCents: number): number {
  if (limitCents <= 0) return 0;
  if (usedCents >= limitCents) return 100;
  if (usedCents <= 0) return 0;
  return Math.max(1, Math.min(99, Math.floor((usedCents / limitCents) * 100)));
}

export function ModelSelectorUsageView({
  onBack,
  contextUsageSlot,
}: {
  onBack: () => void;
  contextUsageSlot?: React.ReactNode;
}) {
  const { data, isLoading } = useBillingMe();

  const isPlusPlan = data?.plan === "plus";
  const defaultGrantCents = isPlusPlan ? 600 : 2800;
  const grantCents =
    data && data.creditGrantCents > 0
      ? data.creditGrantCents
      : defaultGrantCents;

  const windows = data?.usageWindows ?? null;
  const monthlyRemainingCents = windows
    ? Math.max(0, windows.monthly.limitCents - windows.monthly.usedCents)
    : (data?.creditBalanceCents ?? 0);
  const effectiveRemainingCents =
    data && data.creditBalanceCents >= 0
      ? windows
        ? Math.min(data.creditBalanceCents, monthlyRemainingCents)
        : data.creditBalanceCents
      : 0;

  const extraCredits = data?.topUpBalanceCents ?? 0;

  return (
    <div className="p-3 sm:p-2.5">
      <button
        type="button"
        onClick={onBack}
        className="flex w-full items-center gap-1.5 rounded-lg px-1.5 py-1.5 text-left text-sm font-medium text-foreground transition-colors hover:bg-muted/60 cursor-pointer sm:py-1 sm:text-xs"
      >
        <ChevronLeft
          className="size-4 text-muted-foreground sm:size-3.5"
          strokeWidth={1.75}
        />
        <span>Usage</span>
      </button>

      <div className="mt-2.5 space-y-3 px-1.5 pb-2 text-sm sm:text-xs">
        {isLoading && !data ? (
          <div className="py-6 text-center text-muted-foreground">
            Loading usage...
          </div>
        ) : data ? (
          <>
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-medium text-foreground">
                {data.planName || "Current plan"}
              </span>
              <span className="shrink-0 font-mono text-xs tabular-nums">
                <span className="font-medium text-foreground">
                  {formatUsdCents(effectiveRemainingCents)}
                </span>
                <span className="ml-1 text-muted-foreground">left</span>
              </span>
            </div>

            {windows ? (
              <div className="space-y-2">
                {(
                  [
                    { label: "5h", win: windows.fiveHour },
                    { label: "7d", win: windows.weekly },
                    { label: "30d", win: windows.monthly },
                  ] as const
                ).map(({ label, win }) => {
                  const pct = getUsageWindowPercent(
                    win.usedCents,
                    win.limitCents,
                  );
                  const isFull = win.usedCents >= win.limitCents;
                  const isWarn = !isFull && pct >= 80;
                  return (
                    <div key={label} className="flex items-center gap-2.5">
                      <span className="w-7 shrink-0 font-mono text-xs text-muted-foreground sm:text-[11px]">
                        {label}
                      </span>
                      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-foreground/[0.08]">
                        <div
                          className={cn(
                            "h-full rounded-full transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
                            isFull
                              ? "bg-red-500"
                              : isWarn
                                ? "bg-amber-500"
                                : "bg-foreground/75",
                          )}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <span
                        className={cn(
                          "w-9 shrink-0 text-right font-mono text-xs tabular-nums sm:text-[11px]",
                          isFull
                            ? "font-medium text-red-500 dark:text-red-400"
                            : isWarn
                              ? "font-medium text-amber-600 dark:text-amber-400"
                              : pct > 0
                                ? "text-foreground/85"
                                : "text-muted-foreground/70",
                        )}
                      >
                        {pct}%
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Plan grant</span>
                <span className="font-mono tabular-nums text-foreground">
                  {formatUsdCents(data.creditBalanceCents)} /{" "}
                  {formatUsdCents(grantCents)}
                </span>
              </div>
            )}

            {extraCredits > 0 ? (
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Extra credits</span>
                <span className="font-mono tabular-nums text-foreground">
                  {formatUsdCents(extraCredits)}
                </span>
              </div>
            ) : null}

            {data.expiresAt &&
            new Date(data.expiresAt).getTime() > Date.now() ? (
              <div className="flex items-center justify-between border-t border-border/50 pt-2 text-xs text-muted-foreground">
                <span>Renews</span>
                <span className="font-mono tabular-nums text-foreground/85">
                  {formatExpirationDate(data.expiresAt)}
                </span>
              </div>
            ) : null}

            {contextUsageSlot ? (
              <div className="flex items-center justify-between border-t border-border/50 pt-2 text-xs">
                <span className="text-muted-foreground">Chat context</span>
                <div>{contextUsageSlot}</div>
              </div>
            ) : null}

            <div className="border-t border-border/50 pt-2">
              <Link
                href="/settings/usage"
                className="flex items-center justify-between rounded-lg px-1.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
              >
                <span>Open full usage &amp; billing</span>
                <ExternalLink className="size-3.5" strokeWidth={1.5} />
              </Link>
            </div>
          </>
        ) : (
          <div className="py-4 text-center text-xs text-muted-foreground">
            Unable to load usage
          </div>
        )}
      </div>
    </div>
  );
}
