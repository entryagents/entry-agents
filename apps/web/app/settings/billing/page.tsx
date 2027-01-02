"use client";

import { ChevronDown, Loader2, Plus } from "lucide-react";
import Link from "next/link";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { toast } from "sonner";
import useSWR from "swr";
import { BillingActionScope } from "./billing-action-scope";
import {
  hasMatchingCreditBreakdown,
  outstandingCreditCents,
} from "./billing-balance-display";
import type { getMonthlyCreditReport } from "@/lib/billing/monthly-report";
import { currentReportingMonth } from "@/lib/billing/monthly-report-period";
import {
  expiredCreditReceiptKey,
  isCurrentMonthlyReceipt,
  needsExpiredPassRefresh,
  nextBillingBoundaryDelay,
} from "./billing-display-clock";
import {
  formatExpirationDate,
  useBillingMe,
  triggerBillingSync,
} from "@/components/sidebar-billing-widget";
import { Button } from "@/components/ui/button";
import { useSession } from "@/hooks/use-session";
import {
  resolvePlanNairaPrice,
  resolveTopupNairaPrice,
} from "@/lib/billing/plans";
import { formatUsdCents } from "@/lib/format-usd";
import {
  BILLING_TOPUP_AMOUNTS_CENTS,
  readTopupPickerIntent,
} from "./topup-picker-intent";

const PLAN_PRICE_CENTS: Record<string, number> = {
  free: 0,
  sprint_weekly: 150,
  sprint_monthly: 400,
  builder_weekly: 350,
  builder_monthly: 1000,
  scale_weekly: 800,
  scale_monthly: 2500,
  plus: 400,
  entry: 1000,
  goat: 1000,
  pro: 2000,
  max: 2500,
};

function getDaysUntil(isoString: string | null | undefined): number | null {
  if (!isoString) return null;
  const target = new Date(isoString).getTime();
  if (Number.isNaN(target)) return null;
  const diffMs = target - Date.now();
  if (diffMs <= 0) return null;
  return Math.max(1, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
}

export default function SettingsBillingPage() {
  const {
    data: billing,
    isLoading: isBillingLoading,
    isValidating: isBillingValidating,
    error: billingError,
    mutate: refreshBilling,
    retry: retryBilling,
  } = useBillingMe();
  const { session, error: sessionError } = useSession();
  const accountId = session?.user?.id;
  const monthlyAccountId = sessionError ? undefined : accountId;
  const previousAccount = useRef(accountId);
  const [clock, setClock] = useState(() => Date.now());
  const now = Date.now();
  const reportMonth = currentReportingMonth(new Date(now)).start.toISOString();
  const needsPassRefresh = needsExpiredPassRefresh(billing, now);
  const expiredCreditKey = expiredCreditReceiptKey(billing, now);
  const expiredPassKey =
    needsPassRefresh && billing ? `${billing.plan}:${billing.expiresAt}` : null;
  const expiryReceiptKey =
    expiredPassKey || expiredCreditKey
      ? `${accountId}:${expiredPassKey ?? ""}:${expiredCreditKey ?? ""}`
      : null;
  useEffect(() => {
    const update = () => setClock(Date.now());
    const timer = window.setTimeout(
      update,
      nextBillingBoundaryDelay(billing, now, Date.now()),
    );
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [billing, clock, now]);
  useEffect(() => {
    if (expiryReceiptKey) void refreshBilling().catch(() => {});
  }, [expiryReceiptKey, refreshBilling]);
  const {
    data: monthlyReport,
    error: monthlyError,
    mutate: refreshMonthly,
    isValidating: isMonthlyValidating,
  } = useSWR(
    monthlyAccountId
      ? (["/api/billing/monthly", monthlyAccountId, reportMonth] as const)
      : null,
    async ([url, owner, month]) => {
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) throw new Error("Monthly usage unavailable");
      const report = (await response.json()) as Awaited<
        ReturnType<typeof getMonthlyCreditReport>
      >;
      if (!isCurrentMonthlyReceipt(report, owner, Date.parse(month))) {
        throw new Error("Monthly usage receipt could not be verified");
      }
      return report;
    },
    { refreshInterval: 30000 },
  );
  // SWR validation state updates on render; guard same-task clicks immediately.
  const monthlyRetryTickets = useRef(new Map<string, symbol>());
  const searchParams = useSearchParams();
  const requestedTopup = readTopupPickerIntent(searchParams);
  const [isCheckingOut, setIsCheckingOut] = useState<number | null>(null);
  const [topupPickerAccount, setTopupPickerAccount] = useState<string | null>(
    null,
  );
  const showTopupPicker = Boolean(
    accountId && topupPickerAccount === accountId,
  );
  const [topupCurrency, setTopupCurrency] = useState<{
    accountId?: string;
    currency: "NGN" | "USD";
  } | null>(null);
  const [savingPreference, setSavingPreference] = useState(false);
  const [actions] = useState(() => new BillingActionScope());
  const handledTopupIntent = useRef<number | null>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const isNgn = billing?.detectedCurrency === "NGN";
  const selectedTopupCurrency =
    (topupCurrency?.accountId === accountId
      ? topupCurrency?.currency
      : undefined) ?? (isNgn ? "NGN" : "USD");

  useLayoutEffect(() => {
    const deactivate = actions.activate(accountId);
    setIsCheckingOut(null);
    setSavingPreference(false);
    return deactivate;
  }, [accountId, actions]);

  useEffect(() => {
    if (previousAccount.current === accountId) return;
    previousAccount.current = accountId;
    setTopupCurrency(null);
    setTopupPickerAccount(null);
    handledTopupIntent.current = null;
  }, [accountId]);

  useEffect(() => {
    if (requestedTopup === null) {
      handledTopupIntent.current = null;
      return;
    }
    if (
      !billing ||
      billingError ||
      needsPassRefresh ||
      expiredCreditKey ||
      billing.plan === "free" ||
      handledTopupIntent.current === requestedTopup
    )
      return;
    handledTopupIntent.current = requestedTopup;
    setTopupPickerAccount(accountId ?? null);
  }, [
    accountId,
    billing,
    billingError,
    expiredCreditKey,
    needsPassRefresh,
    requestedTopup,
  ]);

  useEffect(() => {
    if (
      showTopupPicker &&
      requestedTopup !== null &&
      handledTopupIntent.current === requestedTopup
    ) {
      pickerRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [showTopupPicker, requestedTopup]);

  const handleTopup = async (amountCents: number) => {
    const actionNow = Date.now();
    if (
      billingError ||
      !balanceVerified ||
      !billing ||
      needsExpiredPassRefresh(billing, actionNow) ||
      expiredCreditReceiptKey(billing, actionNow)
    )
      return;
    const ticket = actions.begin("checkout", accountId);
    if (!ticket || billing.userId !== ticket.accountId) {
      if (ticket) actions.finish(ticket);
      return;
    }
    setIsCheckingOut(amountCents);
    let redirecting = false;
    try {
      const res = await fetch("/api/billing/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          topupAmountCents: amountCents,
          currency: selectedTopupCurrency,
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        checkoutUrl?: string;
        error?: string;
      } | null;
      if (!actions.isCurrent(ticket)) return;
      if (!res.ok) {
        toast.error(data?.error ?? "Failed to create top-up checkout");
        return;
      }
      if (!data?.checkoutUrl) throw new Error("No checkout link returned");
      window.location.href = data.checkoutUrl;
      redirecting = true;
    } catch {
      if (actions.isCurrent(ticket)) {
        toast.error("An unexpected error occurred starting checkout");
      }
    } finally {
      if (!redirecting && actions.finish(ticket)) {
        setIsCheckingOut(null);
      }
    }
  };

  if (!billing && billingError) {
    return (
      <div
        role="alert"
        className="space-y-3 py-8 text-sm text-muted-foreground"
      >
        <p>Billing could not be loaded. Your balance has not been verified.</p>
        <Button type="button" onClick={() => void retryBilling()}>
          Retry billing
        </Button>
      </div>
    );
  }
  if (isBillingLoading && !billing)
    return <div className="py-8 text-sm text-muted-foreground">Loading…</div>;
  if (!billing)
    return (
      <div className="py-8 text-sm text-muted-foreground">
        Billing information unavailable.
      </div>
    );

  // An expired non-admin receipt cannot verify the current plan or balance.
  // The server rechecks expiry and returns Free (or a replacement pass); never
  // synthesize a balance or allow a stale paid receipt to start checkout.
  if (needsPassRefresh) {
    return (
      <div className="space-y-3 py-8">
        <h1 className="text-xl font-semibold">Billing</h1>
        <p role="status" className="text-sm text-muted-foreground">
          Pass ended.{" "}
          {billingError
            ? "Billing temporarily unavailable."
            : "Updating your plan and balance…"}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={isBillingValidating}
          onClick={() => void retryBilling()}
        >
          {isBillingValidating ? "Updating…" : "Retry"}
        </Button>
      </div>
    );
  }
  const isPaidPlan = billing.plan !== "free";
  const isWeeklyPass = billing.plan.endsWith("_weekly");
  const passCycleLabel = isWeeklyPass ? "7-day pass" : "monthly pass";
  const priceCents = PLAN_PRICE_CENTS[billing.plan] ?? 0;
  const planPriceLabel = isNgn
    ? `₦${resolvePlanNairaPrice(billing.plan, priceCents).toLocaleString("en-NG")}`
    : formatUsdCents(priceCents);
  const passCycleSuffix = !isPaidPlan ? "· No renewal" : `/ ${passCycleLabel}`;
  const grantCents = billing.creditGrantCents ?? 0;
  const topUpBalanceCents = billing.topUpBalanceCents ?? 0;
  const giftedCreditCents = billing.giftedCreditCents ?? 0;
  const totalAvailableCents = Math.max(0, billing.creditBalanceCents);
  const balanceVerified =
    expiredCreditKey === null && hasMatchingCreditBreakdown(billing);
  const outstandingCents = balanceVerified
    ? outstandingCreditCents(billing.creditBalanceCents)
    : 0;
  const planCreditCents = billing.planCreditCents ?? 0;
  const freeCreditCents = billing.freeCreditCents ?? 0;
  const passDays = getDaysUntil(billing.expiresAt);
  const passExpired = Boolean(billing.expiresAt) && passDays === null;
  const sandbox = billing.sandboxUsage;
  const availableMonth =
    monthlyReport &&
    isCurrentMonthlyReceipt(monthlyReport, monthlyAccountId, now) &&
    !monthlyError
      ? monthlyReport
      : null;
  const monthlyUnavailable = Boolean(
    monthlyError || (monthlyReport && !availableMonth),
  );
  const grantRows = [
    ...(isPaidPlan || planCreditCents > 0
      ? [
          {
            name: isWeeklyPass ? "7-day pass" : "Pass credit",
            cents: planCreditCents,
            expires:
              planCreditCents > 0 && billing.expiresAt
                ? formatExpirationDate(billing.expiresAt)
                : planCreditCents > 0
                  ? "Unavailable"
                  : "No active credit",
          },
        ]
      : []),
    ...(!isPaidPlan || freeCreditCents > 0
      ? [
          {
            name: "Starter credit",
            cents: freeCreditCents,
            expires:
              freeCreditCents > 0
                ? billing.freeExpiresAt
                  ? formatExpirationDate(billing.freeExpiresAt)
                  : "Unavailable"
                : "No active credit",
          },
        ]
      : []),
    ...(giftedCreditCents > 0
      ? [
          {
            name: "Gifted credit",
            cents: giftedCreditCents,
            expires: billing.giftedExpiresAt
              ? formatExpirationDate(billing.giftedExpiresAt)
              : "Unavailable",
          },
        ]
      : []),
    {
      name: "Purchased credit",
      cents: topUpBalanceCents,
      expires: "Never expires",
    },
  ];
  return (
    <div className="space-y-3 md:max-w-3xl" data-billing-layout="compact">
      <h1 className="text-xl font-semibold tracking-tight text-foreground">
        Billing
      </h1>
      {billingError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 p-3 text-sm"
        >
          <span>
            Showing last-known billing data. Checkout and preference changes are
            paused.
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void retryBilling()}
          >
            Retry
          </Button>
        </div>
      ) : null}

      <section
        aria-label="Current plan and credit balance"
        className="overflow-hidden rounded-xl border border-border bg-card"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 p-4">
          <div className="min-w-0">
            <div className="text-xs font-medium text-muted-foreground">
              Current plan
            </div>
            <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <h2 className="text-lg font-semibold tracking-tight">
                {billing.planName}
                {isPaidPlan ? " Pass" : " Plan"}
                {passExpired ? " · Ended" : ""}
              </h2>
              <span className="text-xs tabular-nums text-muted-foreground">
                {planPriceLabel} {passCycleSuffix}
              </span>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {!isPaidPlan
                ? "Permanent plan · Starter credit does not renew"
                : passExpired && billing.isAdmin
                  ? "Pass ended · Admin access unchanged"
                  : passDays !== null && billing.expiresAt
                    ? `Ends ${formatExpirationDate(billing.expiresAt)} · ${passDays} ${passDays === 1 ? "day" : "days"} left`
                    : "Pass end unavailable"}
            </p>
            {isPaidPlan && !passExpired ? (
              <p className="mt-1 text-xs text-muted-foreground">
                One-time payment · No automatic renewal
              </p>
            ) : null}
          </div>
          <Button asChild size="sm" variant="outline">
            <Link href="/pricing">{isPaidPlan ? "View plans" : "Upgrade"}</Link>
          </Button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border p-4">
          <div className="min-w-0">
            <div className="text-xs font-medium text-muted-foreground">
              {billingError ? "Last-known credit balance" : "Available credit"}
            </div>
            <div className="mt-1 font-mono text-3xl font-semibold tracking-tight tabular-nums">
              {balanceVerified ? formatUsdCents(totalAvailableCents) : "—"}
            </div>
            {!balanceVerified ? (
              <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                <p role="status">Credit details updating.</p>
                {!billingError && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-xs"
                    aria-label="Retry credit details"
                    disabled={isBillingValidating}
                    onClick={() => void retryBilling()}
                  >
                    {isBillingValidating ? "Updating…" : "Retry"}
                  </Button>
                )}
              </div>
            ) : outstandingCents > 0 ? (
              <p className="mt-1 text-xs text-muted-foreground">
                Outstanding usage: {formatUsdCents(outstandingCents)}. New
                credit covers this first.
              </p>
            ) : null}
          </div>
          {isPaidPlan ? (
            <Button
              type="button"
              size="sm"
              aria-expanded={showTopupPicker}
              aria-controls="billing-topup-picker"
              disabled={
                (Boolean(billingError) || !balanceVerified) && !showTopupPicker
              }
              onClick={() =>
                setTopupPickerAccount(
                  showTopupPicker ? null : (accountId ?? null),
                )
              }
            >
              <Plus className="mr-1 size-3.5" strokeWidth={1.5} /> Add credit
            </Button>
          ) : null}
        </div>
        {isPaidPlan && showTopupPicker ? (
          <div
            id="billing-topup-picker"
            ref={pickerRef}
            className="flex flex-wrap items-center gap-2 border-t border-border p-3"
          >
            <span className="mr-1 text-xs font-medium text-muted-foreground">
              Select top-up amount
            </span>
            <label className="flex items-center gap-2 text-xs">
              Checkout currency
              <select
                aria-label="Checkout currency"
                value={selectedTopupCurrency}
                disabled={
                  isCheckingOut !== null ||
                  Boolean(billingError) ||
                  !balanceVerified
                }
                onChange={(event) =>
                  setTopupCurrency({
                    accountId,
                    currency: event.target.value === "NGN" ? "NGN" : "USD",
                  })
                }
                className="rounded border border-border bg-background p-1"
              >
                <option value="USD">USD ($)</option>
                <option value="NGN">NGN (₦)</option>
              </select>
            </label>
            {BILLING_TOPUP_AMOUNTS_CENTS.map((amount) => {
              const ngnApprox = resolveTopupNairaPrice(amount);
              return (
                <Button
                  key={amount}
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={
                    isCheckingOut !== null ||
                    Boolean(billingError) ||
                    !balanceVerified
                  }
                  onClick={() => void handleTopup(amount)}
                  className="h-7 cursor-pointer rounded-md bg-background px-2.5 font-mono text-xs font-medium tabular-nums"
                >
                  {isCheckingOut === amount ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : selectedTopupCurrency === "NGN" ? (
                    `+$${amount / 100} (₦${ngnApprox.toLocaleString("en-NG")})`
                  ) : (
                    `+$${amount / 100}`
                  )}
                </Button>
              );
            })}
          </div>
        ) : null}
      </section>

      <section
        aria-label="Monthly posted usage"
        className="rounded-xl border border-border bg-card p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">This month</h2>
          <span className="text-xs text-muted-foreground">
            {new Date(reportMonth).toLocaleDateString("en-US", {
              month: "long",
              year: "numeric",
              timeZone: "UTC",
            })}{" "}
            · UTC
          </span>
        </div>
        {availableMonth ? (
          <dl className="mt-3 grid grid-cols-2 gap-3">
            <div className="min-w-0">
              <dt className="text-xs text-muted-foreground">
                Model credit debited
              </dt>
              <dd className="mt-1 font-mono text-lg font-semibold tabular-nums">
                {formatUsdCents(availableMonth.modelDebitCents)}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs text-muted-foreground">
                Workspace overflow
              </dt>
              <dd className="mt-1 font-mono text-lg font-semibold tabular-nums">
                {formatUsdCents(availableMonth.sandboxDebitCents)}
              </dd>
            </div>
          </dl>
        ) : (
          <div className="mt-2 flex items-center justify-between gap-2">
            <p role="status" className="text-xs text-muted-foreground">
              {monthlyUnavailable ? "Monthly usage unavailable." : "Loading…"}
            </p>
            {monthlyUnavailable && monthlyAccountId ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="Retry monthly usage"
                disabled={isMonthlyValidating}
                onClick={() => {
                  const key = JSON.stringify([monthlyAccountId, reportMonth]);
                  if (
                    isMonthlyValidating ||
                    monthlyRetryTickets.current.has(key)
                  )
                    return;
                  const ticket = Symbol("monthly retry");
                  monthlyRetryTickets.current.set(key, ticket);
                  void refreshMonthly()
                    .catch(() => {})
                    .finally(() => {
                      if (monthlyRetryTickets.current.get(key) === ticket) {
                        monthlyRetryTickets.current.delete(key);
                      }
                    });
                }}
                className="h-6 px-2 text-xs"
              >
                {isMonthlyValidating ? "Retrying…" : "Retry"}
              </Button>
            ) : null}
          </div>
        )}
      </section>

      <section
        aria-label="Credit grants and expiration"
        className="rounded-xl border border-border bg-card px-4 py-3"
      >
        <h3 className="text-xs font-medium text-muted-foreground">
          Credit grants
        </h3>
        {balanceVerified ? (
          <dl className="mt-2 divide-y divide-border/60">
            {grantRows.map((row) => (
              <div
                key={row.name}
                className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 py-2 text-sm"
              >
                <dt className="min-w-0">
                  <span className="font-medium">{row.name}</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {row.expires}
                  </span>
                </dt>
                <dd className="font-mono tabular-nums">
                  {formatUsdCents(row.cents)}
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="mt-1 text-xs text-muted-foreground">
            Waiting for matching plan and credit details.
          </p>
        )}
        {isPaidPlan ? (
          <details className="group mt-2 border-t border-border/60 pt-2 text-xs text-muted-foreground">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 font-medium">
              Pass terms{" "}
              <ChevronDown className="size-3.5 group-open:rotate-180" />
            </summary>
            <p className="mt-2 leading-relaxed">
              Includes {formatUsdCents(grantCents)} in model credit. A confirmed
              new pass replaces the current period and unused pass credit.
              Purchased credit is kept.
            </p>
          </details>
        ) : null}
      </section>

      {billing.usageWindows && !billing.isAdmin ? (
        <details
          className="group rounded-xl border border-border bg-card p-4"
          aria-label="Model credit usage limits"
        >
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold">Model limits</h2>
              <p className="mt-1 text-xs text-muted-foreground">
                {[
                  ["5h", billing.usageWindows.fiveHour],
                  ["7d", billing.usageWindows.weekly],
                  ["Pass", billing.usageWindows.monthly],
                ]
                  .map(([label, window]) => {
                    const w = window as NonNullable<
                      typeof billing.usageWindows
                    >["fiveHour"];
                    return `${label} ${formatUsdCents(Math.max(0, w.limitCents - w.usedCents))}`;
                  })
                  .join(" · ")}{" "}
                remaining
              </p>
            </div>
            <ChevronDown className="size-4 shrink-0 text-muted-foreground group-open:rotate-180" />
          </summary>
          <dl className="mt-3 divide-y divide-border">
            {(
              [
                ["5-hour window", billing.usageWindows.fiveHour],
                ["7-day window", billing.usageWindows.weekly],
                ["Pass window", billing.usageWindows.monthly],
              ] as const
            ).map(([label, window]) => (
              <div
                key={label}
                className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 py-2 text-sm"
              >
                <dt>
                  {label}
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {window.resetsAt
                      ? `${label === "Pass window" ? "Pass ends" : "Next reset"}: ${new Date(window.resetsAt).toLocaleString()}`
                      : "Reset unavailable"}
                  </span>
                </dt>
                <dd className="text-right font-mono tabular-nums">
                  {formatUsdCents(
                    Math.max(0, window.limitCents - window.usedCents),
                  )}
                  <span className="block text-xs text-muted-foreground">
                    of {formatUsdCents(window.limitCents)}
                  </span>
                </dd>
              </div>
            ))}
          </dl>
          <p className="mt-2 text-xs text-muted-foreground">
            Window limits can block requests even when credit remains.
          </p>
        </details>
      ) : null}

      {sandbox ? (
        <section
          aria-label="Cloud workspace usage"
          className="rounded-xl border border-border bg-card p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">Cloud workspaces</h2>
            <span className="rounded-md border border-border px-2 py-0.5 text-xs font-medium">
              {sandbox.billingMode === "included"
                ? "Included hours"
                : sandbox.billingMode === "overflow"
                  ? "Using credit balance"
                  : "VM limit reached"}
            </span>
          </div>
          <div className="mt-3 flex flex-wrap items-baseline justify-between gap-2 text-xs text-muted-foreground">
            <span>
              <strong className="font-mono text-sm text-foreground">
                {sandbox.usedHours.toFixed(1)} / {sandbox.includedHours}
              </strong>{" "}
              vCPU-hrs
            </span>
            <span>
              {billing.maxConcurrentVms ?? 1} concurrent{" "}
              {(billing.maxConcurrentVms ?? 1) === 1 ? "VM" : "VMs"}
              {billing.heavyVmAllowed
                ? ` · ${billing.maxConcurrentVcpus ?? 8} vCPUs`
                : ""}
            </span>
          </div>
          <div
            className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-label="Included workspace hours used"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.min(
              100,
              sandbox.includedHours > 0
                ? Math.round((sandbox.usedHours / sandbox.includedHours) * 100)
                : 100,
            )}
          >
            <div
              className="h-full rounded-full bg-foreground"
              style={{
                width: `${Math.min(100, sandbox.includedHours > 0 ? Math.round((sandbox.usedHours / sandbox.includedHours) * 100) : 100)}%`,
              }}
            />
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            {billing.isAdmin
              ? "Admin exempt from workspace overflow charges."
              : isPaidPlan
                ? `Extra workspace hours draw from credit at ${formatUsdCents(sandbox.standardOverflowCentsPerHour)}/hr (1 vCPU).`
                : "Free workspaces stop at the included limit. Upgrade for balance-backed extra hours."}
          </p>
          <details className="group mt-3 border-t border-border pt-3">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs font-medium">
              Workspace details{" "}
              <ChevronDown className="size-3.5 text-muted-foreground group-open:rotate-180" />
            </summary>
            <div className="mt-2 space-y-3 text-xs text-muted-foreground">
              <p>
                {isPaidPlan
                  ? `Included capacity per ${passCycleLabel}.`
                  : "1 vCPU · 4 GB · 100 GB."}
                {billing.heavyVmAllowed
                  ? ` 2 vCPU ${formatUsdCents(sandbox.heavyOverflowCentsPerHour)}/hr · 4 vCPU ${formatUsdCents(sandbox.ultraOverflowCentsPerHour ?? 48)}/hr.`
                  : ""}
              </p>
              {sandbox.runway ? (
                <dl className="space-y-2">
                  {(billing.heavyVmAllowed
                    ? (["1x4", "2x8", "4x16"] as const)
                    : (["1x4"] as const)
                  ).map((size) => (
                    <div
                      className="flex flex-wrap items-center justify-between gap-1"
                      key={size}
                    >
                      <dt>
                        {size === "1x4"
                          ? "1 vCPU · 4 GB"
                          : size === "2x8"
                            ? "2 vCPU · 8 GB"
                            : "4 vCPU · 16 GB"}
                      </dt>
                      <dd className="font-medium text-foreground">
                        {billing.isAdmin
                          ? "Admin exempt"
                          : sandbox.runway?.inOverflow
                            ? sandbox.runway.bySize[size].overflowLabel
                            : sandbox.runway?.bySize[size].includedLabel}
                        {!billing.isAdmin
                          ? sandbox.runway?.inOverflow
                            ? " balance runway"
                            : " included left"
                          : ""}
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : null}
              {sandbox.overflowCentsThisCycle > 0 ? (
                <p>
                  Overflow charged this usage cycle:{" "}
                  <span className="font-medium text-foreground">
                    {formatUsdCents(sandbox.overflowCentsThisCycle)}
                  </span>
                </p>
              ) : null}
              {billing.heavyVmAllowed ? (
                <label
                  htmlFor="auto-step-down-overflow"
                  aria-label="Auto-step down to 1 vCPU before overflow"
                  className="flex cursor-pointer items-center justify-between gap-3 border-t border-border pt-3 text-xs"
                >
                  <div>
                    <div className="font-medium text-foreground">
                      Auto-step down to 1 vCPU before overflow
                    </div>
                    <div className="text-muted-foreground">
                      Drops larger workspaces to 1x4 (
                      {formatUsdCents(sandbox.standardOverflowCentsPerHour)}
                      /hr) when included hours end.
                    </div>
                  </div>
                  <input
                    id="auto-step-down-overflow"
                    type="checkbox"
                    checked={billing.autoStepDownOnOverflow ?? true}
                    disabled={savingPreference || Boolean(billingError)}
                    onChange={async (e) => {
                      const checked = e.target.checked;
                      const ticket = actions.begin("preference", accountId);
                      if (!ticket || billing.userId !== ticket.accountId) {
                        if (ticket) actions.finish(ticket);
                        return;
                      }
                      setSavingPreference(true);
                      try {
                        const res = await fetch("/api/billing/me", {
                          method: "PATCH",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({
                            autoStepDownOnOverflow: checked,
                          }),
                        });
                        if (!actions.isCurrent(ticket)) return;
                        if (!res.ok) throw new Error("Preference not saved");
                        await refreshBilling(
                          (current) =>
                            current?.userId === ticket.accountId &&
                            actions.isCurrent(ticket)
                              ? { ...current, autoStepDownOnOverflow: checked }
                              : current,
                          { revalidate: false },
                        );
                        if (!actions.isCurrent(ticket)) return;
                        triggerBillingSync();
                        toast.success(
                          checked
                            ? "Auto-step down enabled before paid overflow"
                            : "Auto-step down disabled",
                        );
                      } catch {
                        if (actions.isCurrent(ticket)) {
                          toast.error("Could not update preference");
                          void refreshBilling();
                        }
                      } finally {
                        if (actions.finish(ticket)) setSavingPreference(false);
                      }
                    }}
                    className="size-4 shrink-0 rounded border-border"
                  />
                </label>
              ) : null}
            </div>
          </details>
        </section>
      ) : null}
    </div>
  );
}
