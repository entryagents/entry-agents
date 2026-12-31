"use client";

import { ChevronLeft, ExternalLink } from "lucide-react";
import Link from "next/link";
import { useRef, useState } from "react";
import { useBillingMe } from "@/components/sidebar-billing-widget";
import { formatUsdCents } from "@/lib/format-usd";
import { cn } from "@/lib/utils";
import {
  resolveModelCreditUsageDisplay,
  type ModelCreditNotice,
} from "@/lib/model-credit-notice";

function getUsageWindowPercent(usedCents: number, limitCents: number): number {
  if (limitCents <= 0) return 0;
  if (usedCents >= limitCents) return 100;
  if (usedCents <= 0) return 0;
  return Math.max(1, Math.min(99, Math.floor((usedCents / limitCents) * 100)));
}

function formatResetCountdown(
  resetsAt: string | null | undefined,
  mode: "rolling" | "fixed",
  fallbackWindow: string,
): string {
  if (resetsAt) {
    const diffMs = new Date(resetsAt).getTime() - Date.now();
    if (Number.isFinite(diffMs) && diffMs > 0) {
      const totalMins = Math.ceil(diffMs / 60_000);
      const days = Math.floor(totalMins / (60 * 24));
      const hours = Math.floor((totalMins % (60 * 24)) / 60);
      const mins = totalMins % 60;
      if (days > 0) {
        return `Resets in ${days}d ${hours}h`;
      }
      if (hours > 0) {
        return `Resets in ${hours}h ${mins}m`;
      }
      return `Resets in ${mins}m`;
    }
  }
  return mode === "rolling"
    ? `Rolling ${fallbackWindow} window`
    : `Fixed ${fallbackWindow} window`;
}

export function ModelSelectorUsageView({
  onBack,
  modelCreditNotice,
}: {
  onBack: () => void;
  modelCreditNotice?: ModelCreditNotice | null;
}) {
  const {
    data: receipt,
    error,
    isLoading,
    isValidating,
    retry,
  } = useBillingMe();
  // SWR deliberately retains a same-account receipt on transport failure.
  // It is not current usage: don't show old spend/VM balances as live or
  // imply unlimited pacing until the account's usage is verified again.
  const data = error ? undefined : receipt;
  const [retrying, setRetrying] = useState(false);
  const retryLock = useRef(false);
  const retryUsage = async () => {
    if (retryLock.current) return;
    retryLock.current = true;
    setRetrying(true);
    try {
      await retry();
    } finally {
      retryLock.current = false;
      setRetrying(false);
    }
  };
  // A retained receipt may veto a stale plan rate, but a failed refresh
  // must never authorize a monetary quote.
  const { showNotice, showQuote } = resolveModelCreditUsageDisplay(
    modelCreditNotice,
    receipt,
    !error,
  );

  const windows = data?.usageWindows ?? null;
  const sandboxUsage = data?.sandboxUsage ?? null;
  const maxConcurrentVms = data?.maxConcurrentVms ?? 1;
  const mode: "rolling" | "fixed" = windows?.mode ?? "rolling";

  const rows = windows
    ? [
        {
          id: "5h",
          label: "5h limit",
          win: windows.fiveHour,
          resetText: formatResetCountdown(
            windows.fiveHour.resetsAt,
            mode,
            "5h",
          ),
        },
        {
          id: "7d",
          label: "7d limit",
          win: windows.weekly,
          resetText: formatResetCountdown(windows.weekly.resetsAt, mode, "7d"),
        },
        {
          id: "max",
          label: "Max spend",
          win: windows.monthly,
          resetText: null,
        },
      ]
    : [];

  const vmPct = sandboxUsage
    ? sandboxUsage.includedHours > 0
      ? Math.min(
          100,
          Math.round(
            (sandboxUsage.usedHours / sandboxUsage.includedHours) * 100,
          ),
        )
      : 100
    : 0;
  const vmBlocked = sandboxUsage?.billingMode === "blocked";
  const vmOverflow = sandboxUsage?.billingMode === "overflow";
  const vmWarn = !vmBlocked && (vmOverflow || vmPct >= 80);

  return (
    <div className="p-2">
      <div className="flex items-center justify-between gap-2 px-1">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1 rounded-lg px-1 py-1 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/60 cursor-pointer"
        >
          <ChevronLeft
            className="size-3.5 text-muted-foreground"
            strokeWidth={1.75}
          />
          <span>Usage</span>
        </button>
        {windows ? (
          <span className="text-[11px] text-muted-foreground">
            {mode === "rolling" ? "Rolling" : "Fixed"}
          </span>
        ) : null}
      </div>

      <div className="mt-2 space-y-2.5 px-2 pb-1 text-xs">
        {showNotice && modelCreditNotice ? (
          <p className="border-b border-border/60 pb-2 leading-relaxed text-muted-foreground">
            <span className="font-medium text-foreground">
              {modelCreditNotice.title}
            </span>
            {showQuote ? (
              <>
                <br />
                {modelCreditNotice.short}.
              </>
            ) : null}
          </p>
        ) : null}
        {isLoading && !data && !error ? (
          <div className="py-3 text-center text-muted-foreground">
            Loading usage
          </div>
        ) : rows.length > 0 || sandboxUsage ? (
          <>
            {rows.map(({ id, label, win, resetText }) => {
              const pct = getUsageWindowPercent(win.usedCents, win.limitCents);
              const isFull = win.usedCents >= win.limitCents;
              const isWarn = !isFull && pct >= 80;
              return (
                <div key={id} className="space-y-1">
                  <div className="flex items-baseline justify-between gap-2 tabular-nums">
                    <span className="font-medium text-foreground">{label}</span>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      <span className="text-foreground/90">
                        {formatUsdCents(win.usedCents)}
                      </span>
                      {" / "}
                      {formatUsdCents(win.limitCents)}
                      <span
                        className={cn(
                          "ml-1.5",
                          isFull
                            ? "font-medium text-red-500 dark:text-red-400"
                            : isWarn
                              ? "font-medium text-amber-600 dark:text-amber-400"
                              : "text-muted-foreground",
                        )}
                      >
                        {pct}%
                      </span>
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/[0.08]">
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
                  {resetText ? (
                    <div className="text-[11px] text-muted-foreground/80 tabular-nums">
                      {resetText}
                    </div>
                  ) : null}
                </div>
              );
            })}

            {sandboxUsage ? (
              <div
                className={cn(
                  "space-y-1",
                  rows.length > 0 && "border-t border-border/50 pt-2",
                )}
              >
                <div className="flex items-baseline justify-between gap-2 tabular-nums">
                  <span className="font-medium text-foreground">Cloud VM</span>
                  <span className="font-mono text-[11px] text-muted-foreground">
                    <span className="text-foreground/90">
                      {sandboxUsage.usedHours.toFixed(1)}h
                    </span>
                    {" / "}
                    {sandboxUsage.includedHours}h
                    <span
                      className={cn(
                        "ml-1.5",
                        vmBlocked
                          ? "font-medium text-red-500 dark:text-red-400"
                          : vmWarn
                            ? "font-medium text-amber-600 dark:text-amber-400"
                            : "text-muted-foreground",
                      )}
                    >
                      {vmPct}%
                    </span>
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/[0.08]">
                  <div
                    className={cn(
                      "h-full rounded-full transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
                      vmBlocked
                        ? "bg-red-500"
                        : vmWarn
                          ? "bg-amber-500"
                          : "bg-foreground/75",
                    )}
                    style={{ width: `${vmPct}%` }}
                  />
                </div>
                <div className="text-[11px] text-muted-foreground/80 tabular-nums">
                  {vmBlocked
                    ? "VM limit reached"
                    : vmOverflow
                      ? `Using credit balance (${formatUsdCents(sandboxUsage.standardOverflowCentsPerHour)}/hr)`
                      : `Up to ${maxConcurrentVms} concurrent ${maxConcurrentVms === 1 ? "VM" : "VMs"}`}
                </div>
              </div>
            ) : null}

            <div className="border-t border-border/50 pt-1.5">
              <Link
                href="/settings/usage"
                className="flex items-center justify-between rounded-md px-1 py-1 text-[11.5px] text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
              >
                <span>Open full usage</span>
                <ExternalLink className="size-3" strokeWidth={1.5} />
              </Link>
            </div>
          </>
        ) : (
          <div className="space-y-2 py-1">
            <div className="flex items-center justify-between gap-2">
              <div role="status" className="text-muted-foreground">
                {data
                  ? `No pacing limits on ${data.planName || "current plan"}`
                  : "Usage unavailable"}
              </div>
              {error ? (
                <button
                  type="button"
                  disabled={retrying || isValidating}
                  onClick={() => void retryUsage()}
                  className="shrink-0 rounded-md px-2 py-1 text-xs font-medium text-foreground hover:bg-muted/50 disabled:opacity-60"
                >
                  {retrying || isValidating ? "Retrying…" : "Retry"}
                </button>
              ) : null}
            </div>
            <Link
              href="/settings/usage"
              className="flex items-center justify-between rounded-md px-1 py-1 text-[11.5px] text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
            >
              <span>Open full usage</span>
              <ExternalLink className="size-3" strokeWidth={1.5} />
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}
