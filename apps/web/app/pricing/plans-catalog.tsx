"use client";

import { ArrowRight, Check } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { LandingFooter } from "@/components/landing/footer";
import { LandingNav } from "@/components/landing/nav";
import {
  buildPricingLoginRedirectUrl,
  classifyBillingAuthResponse,
  isPaidPricingPlanId,
  parsePricingSubscribeIntent,
} from "./pricing-auth-redirect";
import {
  resolveTopupNairaPrice,
  type PlanUsageWindows,
} from "@/lib/billing/plans";
import { formatCreditValueMultiplier } from "@/lib/billing/model-deals";
import { PricingMatrix } from "./pricing-matrix";

export interface PlanDealBadge {
  modelId: string;
  label: string;
  category: "free" | "flash" | "mid" | "frontier";
  stretchMultiplier: number;
  badge: string;
}

export interface PlanRow {
  id: string;
  name: string;
  tier: "free" | "sprint" | "builder" | "scale";
  cadence: "free" | "weekly" | "monthly";
  cycleDays: number | null;
  priceUsdCents: number;
  priceNgn?: number;
  creditGrantCents: number;
  modelAccess: "starter-only" | "all";
  managedFeatures: { automations: boolean; prReviews: boolean };
  dailyPromptLimit?: number | null;
  backgroundRunLabel: string;
  maxConcurrentVms: number;
  maxConcurrentVcpus?: number;
  sandboxHoursCap: number;
  snapshotRetentionDays: number;
  heavyVmAllowed?: boolean;
  overflowAllowed?: boolean;
  deals?: PlanDealBadge[];
  usageWindows?: PlanUsageWindows | null;
}

export type DisplayCurrency = "USD" | "NGN";
export interface OverflowRates {
  standardCentsPerHour: number;
  heavyCentsPerHour: number;
  ultraCentsPerHour: number;
}

interface BillingMeResponse {
  plan: string;
  planName: string;
  creditBalanceCents: number;
  creditGrantCents: number;
}

const TIER_SUBTITLE: Record<PlanRow["tier"], string> = {
  free: "Try Entry with starter credit and a 1 vCPU · 4 GB workspace",
  sprint: "20+ models including frontier models and 4h background runs",
  builder: "3 concurrent Linux VMs and 16h background runs",
  scale: "6 concurrent VMs (8 vCPUs), 1 / 2 / 4 vCPU sizes, and 24h runs",
};

function formatCleanPrice(cents: number): string {
  const dollars = cents / 100;
  if (Number.isInteger(dollars)) {
    return `$${dollars}`;
  }
  return `$${dollars.toFixed(2)}`;
}

function formatNairaPrice(amountNgn: number): string {
  return `₦${Math.round(amountNgn).toLocaleString("en-NG")}`;
}

function formatMoney(cents: number, currency: DisplayCurrency): string {
  if (currency === "NGN") {
    return formatNairaPrice(resolveTopupNairaPrice(cents));
  }
  return formatCleanPrice(cents);
}

function formatPlanDisplayPrice(
  plan: PlanRow,
  currency: DisplayCurrency,
): string {
  if (currency === "NGN") {
    if (plan.priceUsdCents <= 0) return "₦0";
    const ngn =
      typeof plan.priceNgn === "number"
        ? plan.priceNgn
        : Math.round(((plan.priceUsdCents / 100) * 1350) / 100) * 100;
    return formatNairaPrice(ngn);
  }
  return formatCleanPrice(plan.priceUsdCents);
}

function getFlashStretchLabel(plan: PlanRow): string {
  if (!plan.deals) return "Rates unavailable";
  const reduced = plan.deals.some(
    (deal) => deal.stretchMultiplier > 0 && deal.stretchMultiplier < 1,
  );
  const flashDeals = (plan.deals ?? []).filter(
    (d) => d.category === "flash" && d.stretchMultiplier > 1,
  );
  if (flashDeals.length > 0) {
    const maxStretch = Math.max(...flashDeals.map((d) => d.stretchMultiplier));
    return reduced
      ? `${maxStretch}x on Flash · model rates vary`
      : `${maxStretch}x on Flash`;
  }
  const anyStretch = (plan.deals ?? []).filter((d) => d.stretchMultiplier > 1);
  if (anyStretch.length > 0) {
    const maxStretch = Math.max(...anyStretch.map((d) => d.stretchMultiplier));
    return reduced
      ? `Up to ${maxStretch}x stretch · model rates vary`
      : `Up to ${maxStretch}x stretch`;
  }
  return reduced ? "Selected model rates adjusted" : "Standard rate";
}

function getLiveDealsStripSummary(plans: PlanRow[]): string | null {
  const stretchedModels = new Map<
    string,
    { label: string; min: number; max: number }
  >();

  for (const plan of plans) {
    for (const deal of plan.deals ?? []) {
      if (deal.stretchMultiplier > 1) {
        const existing = stretchedModels.get(deal.modelId);
        if (existing) {
          existing.min = Math.min(existing.min, deal.stretchMultiplier);
          existing.max = Math.max(existing.max, deal.stretchMultiplier);
        } else {
          stretchedModels.set(deal.modelId, {
            label: deal.label,
            min: deal.stretchMultiplier,
            max: deal.stretchMultiplier,
          });
        }
      }
    }
  }

  if (stretchedModels.size === 0) return null;

  const entries = Array.from(stretchedModels.values());
  const globalMin = Math.min(...entries.map((e) => e.min));
  const globalMax = Math.max(...entries.map((e) => e.max));
  const names = entries.slice(0, 2).map((e) => e.label);
  const nameText =
    entries.length > 2
      ? `${names.join(", ")} +${entries.length - 2} more`
      : names.join(" & ");
  const rangeText =
    globalMin === globalMax ? `${globalMax}x` : `${globalMin}x–${globalMax}x`;

  return `${nameText} stretched ${rangeText}`;
}

function getPlanBullets(plan: PlanRow, currency: DisplayCurrency): string[] {
  const credit = formatMoney(plan.creditGrantCents, currency);
  const stretch = getFlashStretchLabel(plan);

  return [
    plan.tier === "free"
      ? `${credit} starter credit · ${plan.dailyPromptLimit ?? 5} prompts/day`
      : `${credit} model credit included`,
    plan.modelAccess === "all"
      ? stretch !== "Standard rate"
        ? `All live models (see /model) · ${stretch}`
        : "20+ models including frontier models"
      : "Starter models (see /model)",
    plan.tier === "scale"
      ? `${plan.maxConcurrentVms} concurrent VMs (${plan.maxConcurrentVcpus ?? 8} vCPUs) · 1 / 2 / 4 vCPU up to 16 GB`
      : plan.maxConcurrentVms === 1
        ? "1 cloud Linux VM (1 vCPU · 4 GB · 100 GB)"
        : `${plan.maxConcurrentVms} concurrent VMs (1 vCPU · 4 GB · 100 GB)`,
    plan.tier === "scale"
      ? `${plan.sandboxHoursCap} vCPU-hrs included (${plan.sandboxHoursCap}h @ 1x4 · ${Math.floor(plan.sandboxHoursCap / 2)}h @ 2x8 · ${Math.floor(plan.sandboxHoursCap / 4)}h @ 4x16)`
      : `${plan.sandboxHoursCap} vCPU-hrs cloud VM included`,
    `Up to ${plan.backgroundRunLabel} background runs · ${plan.snapshotRetentionDays}d snapshots`,
    ...(plan.usageWindows
      ? [
          `${formatCleanPrice(plan.usageWindows.fiveHourLimitCents)} / 5h USD credit cap`,
          `${formatCleanPrice(plan.usageWindows.weeklyLimitCents)} / 7d cap · ${formatCleanPrice(plan.usageWindows.monthlyLimitCents)} / pass cap`,
        ]
      : []),
  ];
}

export function PlansCatalog({
  initialPlans,
  initialCurrency = "USD",
  initialOverflowRates,
  initialModelDealPolicyKnown = true,
}: {
  initialPlans: PlanRow[];
  initialCurrency?: DisplayCurrency;
  initialOverflowRates: OverflowRates;
  initialModelDealPolicyKnown?: boolean;
}) {
  const [plans, setPlans] = useState<PlanRow[]>(initialPlans);
  const [overflowRates, setOverflowRates] = useState(initialOverflowRates);
  const [modelDealPolicyKnown, setModelDealPolicyKnown] = useState(
    initialModelDealPolicyKnown,
  );
  const [cadence, setCadence] = useState<"weekly" | "monthly">("monthly");
  const [currency, setCurrency] = useState<DisplayCurrency>(initialCurrency);
  const [pendingPlan, setPendingPlan] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [me, setMe] = useState<BillingMeResponse | null | undefined>(undefined);
  const [authError, setAuthError] = useState(false);
  const [authRetry, setAuthRetry] = useState(0);
  const [confirmation, setConfirmation] = useState<{
    planId: string;
    currency: DisplayCurrency;
  } | null>(null);
  const checkoutInFlight = useRef(false);
  const confirmationRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (confirmation) confirmationRef.current?.focus();
  }, [confirmation]);

  useEffect(() => {
    fetch("/api/billing/plans", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (Array.isArray(data?.plans) && data.plans.length > 0) {
          setPlans(data.plans);
          setModelDealPolicyKnown(true);
        }
        const rates = data?.overflowRates;
        if (
          rates &&
          [
            rates.standardCentsPerHour,
            rates.heavyCentsPerHour,
            rates.ultraCentsPerHour,
          ].every(
            (rate) =>
              typeof rate === "number" && Number.isFinite(rate) && rate >= 0,
          )
        )
          setOverflowRates(rates);
      })
      .catch(() => {});

    // Restore selection, not payment. A fresh explicit click is required after login.
    const intent = parsePricingSubscribeIntent(window.location.search);
    if (intent.cadence) setCadence(intent.cadence);
    if (intent.currency) setCurrency(intent.currency);
    if (intent.planId && intent.currency) {
      setConfirmation({ planId: intent.planId, currency: intent.currency });
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => {
      if (!controller.signal.aborted) setAuthError(true);
      controller.abort();
    }, 10_000);
    fetch("/api/billing/me", { cache: "no-store", signal: controller.signal })
      .then(async (res) => {
        const state = classifyBillingAuthResponse(res.status);
        if (state === "signed-out") return null;
        if (state !== "authenticated")
          throw new Error("Billing account unavailable");
        const data: BillingMeResponse = await res.json();
        if (typeof data?.plan !== "string")
          throw new Error("Billing account unavailable");
        return data;
      })
      .then((data) => {
        if (!controller.signal.aborted) setMe(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setAuthError(true);
      })
      .finally(() => window.clearTimeout(timeout));
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [authRetry]);

  const startCheckout = async (
    planId: string,
    selectedCurrency: DisplayCurrency,
  ) => {
    if (
      checkoutInFlight.current ||
      authError ||
      me === undefined ||
      !isPaidPricingPlanId(planId)
    )
      return;
    checkoutInFlight.current = true;
    if (me === null) {
      window.location.href = buildPricingLoginRedirectUrl(
        planId,
        selectedCurrency,
      );
      return;
    }
    setPendingPlan(planId);
    setErrorMessage(null);
    try {
      const res = await fetch("/api/billing/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planId, currency: selectedCurrency }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        checkoutUrl?: string;
        error?: string;
      };
      if (res.status === 401) {
        window.location.href = buildPricingLoginRedirectUrl(
          planId,
          selectedCurrency,
        );
        return;
      }
      if (!res.ok || !json.checkoutUrl) {
        throw new Error(json.error ?? `Checkout failed (HTTP ${res.status})`);
      }
      window.location.href = json.checkoutUrl;
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Could not start checkout",
      );
      setPendingPlan(null);
      checkoutInFlight.current = false;
    }
  };

  const selectedPlan = plans.find((plan) => plan.id === confirmation?.planId);
  const checkoutDisabled =
    me === undefined || authError || pendingPlan !== null;

  const visiblePlans = plans.filter(
    (p) => p.cadence === "free" || p.cadence === cadence,
  );
  const liveDealsText = getLiveDealsStripSummary(plans);
  const cycleLabel = cadence === "weekly" ? "/ 7-day pass" : "/ monthly pass";

  return (
    <div className="landing min-h-screen bg-(--l-bg) text-(--l-fg)">
      <LandingNav />

      <main className="mx-auto max-w-[1200px] px-4 pb-20 pt-24 sm:px-6 sm:pb-28 sm:pt-32 lg:px-8">
        {/* Centered Header + Cadence & Currency Toggles */}
        <header className="mx-auto max-w-2xl text-center">
          <h1 className="font-display text-balance text-3xl font-semibold leading-[1.06] tracking-[-0.03em] text-(--l-fg) sm:text-5xl">
            Simple, usage-backed pricing
          </h1>
          <p className="mx-auto mt-4 max-w-lg text-sm leading-relaxed text-(--l-fg-2) sm:text-base">
            Every paid pass includes credit equal to its price, with cloud Linux
            workspaces included. Credit value varies by model and plan. One-time
            payment, no auto-charge.
          </p>

          <div className="mt-7 flex flex-col items-center gap-3">
            <div className="flex flex-wrap items-center justify-center gap-3">
              <div
                className="inline-flex items-center rounded-lg border border-(--l-border) bg-(--l-surface) p-1"
                role="tablist"
                aria-label="Pass duration"
              >
                <button
                  type="button"
                  disabled={pendingPlan !== null}
                  role="tab"
                  aria-selected={cadence === "weekly"}
                  onClick={() => {
                    setCadence("weekly");
                    setConfirmation(null);
                  }}
                  className={`cursor-pointer rounded-md px-4 py-1.5 text-xs font-medium transition-colors duration-150 ${
                    cadence === "weekly"
                      ? "bg-(--l-btn-bg) text-(--l-btn-fg)"
                      : "text-(--l-fg-2) hover:text-(--l-fg)"
                  }`}
                >
                  7-day pass
                </button>
                <button
                  type="button"
                  disabled={pendingPlan !== null}
                  role="tab"
                  aria-selected={cadence === "monthly"}
                  onClick={() => {
                    setCadence("monthly");
                    setConfirmation(null);
                  }}
                  className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md px-4 py-1.5 text-xs font-medium transition-colors duration-150 ${
                    cadence === "monthly"
                      ? "bg-(--l-btn-bg) text-(--l-btn-fg)"
                      : "text-(--l-fg-2) hover:text-(--l-fg)"
                  }`}
                >
                  <span>Monthly pass</span>
                  <span
                    className={`font-mono text-[11px] ${
                      cadence === "monthly" ? "opacity-75" : "text-(--l-fg-3)"
                    }`}
                  >
                    Save up to 33%*
                  </span>
                </button>
              </div>

              <div
                className="inline-flex items-center rounded-lg border border-(--l-border) bg-(--l-surface) p-1"
                role="tablist"
                aria-label="Checkout currency"
              >
                <button
                  type="button"
                  disabled={pendingPlan !== null}
                  role="tab"
                  aria-selected={currency === "NGN"}
                  onClick={() => {
                    setCurrency("NGN");
                    setConfirmation(null);
                  }}
                  className={`cursor-pointer rounded-md px-3 py-1.5 text-xs font-medium tabular-nums transition-colors duration-150 ${
                    currency === "NGN"
                      ? "bg-(--l-btn-bg) text-(--l-btn-fg)"
                      : "text-(--l-fg-2) hover:text-(--l-fg)"
                  }`}
                >
                  NGN (₦)
                </button>
                <button
                  type="button"
                  disabled={pendingPlan !== null}
                  role="tab"
                  aria-selected={currency === "USD"}
                  onClick={() => {
                    setCurrency("USD");
                    setConfirmation(null);
                  }}
                  className={`cursor-pointer rounded-md px-3 py-1.5 text-xs font-medium tabular-nums transition-colors duration-150 ${
                    currency === "USD"
                      ? "bg-(--l-btn-bg) text-(--l-btn-fg)"
                      : "text-(--l-fg-2) hover:text-(--l-fg)"
                  }`}
                >
                  USD ($)
                </button>
              </div>
            </div>

            <p className="text-xs text-(--l-fg-3)">
              {currency === "NGN"
                ? "Pay once via Naira bank transfer, local card, or USSD"
                : "Pay once by card · no recurring charges"}
            </p>

            {liveDealsText ? (
              <p className="text-xs text-(--l-fg-3) tabular-nums">
                Active deals: {liveDealsText}
              </p>
            ) : null}
          </div>
        </header>

        <p className="mx-auto mt-4 max-w-2xl text-center text-xs text-(--l-fg-3)">
          *Monthly prices compared with four weekly passes; savings vary by
          plan. Weekly passes last 7 days and monthly passes last one calendar
          month (UTC) from activation. Unused pass credits expire; purchased
          extra credits do not. Credit caps are denominated in USD and reset as
          usage ages out; your current reset times appear in Billing.
        </p>
        {!modelDealPolicyKnown ? (
          <p
            role="status"
            className="mx-auto mt-4 max-w-2xl text-center text-xs text-(--l-fg-3)"
          >
            Model credit rates are temporarily unavailable. Refresh before
            choosing a model.
          </p>
        ) : visiblePlans.some((plan) =>
            plan.deals?.some(
              (deal) =>
                deal.stretchMultiplier > 0 && deal.stretchMultiplier < 1,
            ),
          ) ? (
          <details className="mx-auto mt-4 max-w-2xl rounded-lg border border-(--l-border) p-3 text-xs text-(--l-fg-2)">
            <summary className="cursor-pointer font-medium">
              Selected models use credit faster. See credit value by plan.
            </summary>
            <div className="mt-3 space-y-3">
              <p>
                Each model draws from the same balance. For example, 0.5× value
                means $10 in credit buys $5 of base model usage. The rate also
                applies to extra credits.
              </p>
              {visiblePlans.map((plan) => {
                const reduced = (plan.deals ?? []).filter(
                  (deal) =>
                    deal.stretchMultiplier > 0 && deal.stretchMultiplier < 1,
                );
                if (!reduced.length) return null;
                return (
                  <div key={plan.id}>
                    <p className="font-medium">{plan.name}</p>
                    <ul className="mt-1 space-y-1">
                      {reduced.map((deal) => (
                        <li
                          key={deal.modelId}
                          className="flex flex-wrap justify-between gap-x-3"
                        >
                          <span>{deal.label}</span>
                          <span className="tabular-nums">
                            {formatCreditValueMultiplier(
                              deal.stretchMultiplier,
                            )}{" "}
                            ·{" "}
                            {formatCleanPrice(
                              plan.creditGrantCents * deal.stretchMultiplier,
                            )}{" "}
                            of base usage per{" "}
                            {formatCleanPrice(plan.creditGrantCents)} pass
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                );
              })}
              <Link href="/model" className="underline underline-offset-2">
                Compare model rates
              </Link>
            </div>
          </details>
        ) : null}
        {authError ? (
          <div
            role="alert"
            className="mx-auto mt-6 max-w-lg rounded-lg border border-destructive/30 p-4 text-center text-sm"
          >
            Unable to verify your account. Checkout is paused.
            <button
              type="button"
              className="ml-2 inline-flex min-h-8 items-center rounded-sm underline focus-visible:outline-2 focus-visible:outline-ring"
              onClick={() => {
                setAuthError(false);
                setMe(undefined);
                setAuthRetry((prev) => prev + 1);
              }}
            >
              Retry
            </button>
          </div>
        ) : null}
        {confirmation && selectedPlan ? (
          <section
            ref={confirmationRef}
            tabIndex={-1}
            aria-label="Confirm pass selection"
            className="mx-auto mt-6 max-w-lg space-y-3 rounded-lg border border-(--l-border) bg-(--l-surface) p-4 text-sm"
          >
            <h2 className="font-semibold">
              Confirm {selectedPlan.name}{" "}
              {selectedPlan.cadence === "weekly" ? "7-day" : "monthly"} pass
            </h2>
            <p>
              One-time price:{" "}
              {formatPlanDisplayPrice(selectedPlan, confirmation.currency)} (
              {confirmation.currency}). No auto-charge. You will confirm payment
              with the payment provider.
            </p>
            <p>
              Your new pass starts when payment is confirmed. It replaces any
              existing pass period and unused pass credit, even when the old
              pass has no credit left. Purchased Extra Credits are kept.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={checkoutDisabled}
                className="rounded-lg bg-(--l-btn-bg) px-4 py-2 font-medium text-(--l-btn-fg) disabled:opacity-50"
                onClick={() =>
                  void startCheckout(selectedPlan.id, confirmation.currency)
                }
              >
                {pendingPlan
                  ? "Redirecting…"
                  : me === undefined
                    ? "Checking account…"
                    : me === null
                      ? "Sign in to continue"
                      : "Continue to checkout"}
              </button>
              <button
                type="button"
                disabled={pendingPlan !== null}
                className="underline"
                onClick={() => setConfirmation(null)}
              >
                Cancel
              </button>
            </div>
          </section>
        ) : null}
        {errorMessage ? (
          <div className="mx-auto mt-6 max-w-md rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-2.5 text-center text-xs text-destructive">
            {errorMessage}
          </div>
        ) : null}

        {/* Unified 4-Column Architectural Plan Grid */}
        <section
          aria-label="Plans"
          className="mt-10 overflow-hidden rounded-2xl border border-(--l-border) bg-(--l-surface) sm:mt-12"
        >
          <div className="grid grid-cols-1 divide-y divide-(--l-border) md:grid-cols-2 md:divide-y-0 lg:grid-cols-4 lg:divide-x">
            {visiblePlans.map((plan, index) => {
              const isBuilder = plan.tier === "builder";
              const isCurrent = me?.plan === plan.id;
              const bullets = getPlanBullets(plan, currency);
              const mdBorderClass =
                index === 1
                  ? "md:border-l md:border-(--l-border) lg:border-l-0"
                  : index === 2
                    ? "md:border-t md:border-(--l-border) lg:border-t-0"
                    : index === 3
                      ? "md:border-l md:border-t md:border-(--l-border) lg:border-l-0 lg:border-t-0"
                      : "";

              return (
                <div
                  key={plan.id}
                  className={`flex flex-col justify-between p-6 sm:p-7 ${
                    isBuilder ? "bg-(--l-surface-3)" : "bg-(--l-surface)"
                  } ${mdBorderClass}`}
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-base font-medium text-(--l-fg)">
                        {plan.name}
                      </h2>
                      {isBuilder ? (
                        <span className="rounded-md border border-(--l-border) bg-(--l-surface) px-2 py-0.5 text-[11px] font-medium text-(--l-fg)">
                          Popular
                        </span>
                      ) : null}
                    </div>

                    <p className="mt-2 text-xs leading-relaxed text-(--l-fg-3) sm:min-h-[36px]">
                      {TIER_SUBTITLE[plan.tier]}
                    </p>

                    <div className="mt-6 flex items-baseline gap-1.5 tabular-nums">
                      <span className="font-display text-4xl font-semibold tracking-[-0.03em] text-(--l-fg)">
                        {formatPlanDisplayPrice(plan, currency)}
                      </span>
                      <span className="text-xs text-(--l-fg-3)">
                        {plan.cadence === "free" ? "forever" : cycleLabel}
                      </span>
                    </div>

                    <div className="mt-6">
                      {plan.tier === "free" ? (
                        <Link
                          href={me ? "/chats" : "/login"}
                          className="flex h-10 w-full items-center justify-center gap-1.5 rounded-lg border border-(--l-border) bg-(--l-surface) px-3 text-xs font-medium text-(--l-fg) transition-colors duration-150 hover:bg-(--l-surface-3)"
                        >
                          <span>{me ? "Open workspace" : "Start free"}</span>
                          <ArrowRight
                            className="h-3.5 w-3.5"
                            strokeWidth={1.6}
                          />
                        </Link>
                      ) : isCurrent ? (
                        <button
                          type="button"
                          disabled={checkoutDisabled}
                          onClick={() => {
                            setErrorMessage(null);
                            setConfirmation({ planId: plan.id, currency });
                          }}
                          className="flex h-10 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-(--l-border) bg-(--l-surface-3) px-3 text-xs font-medium text-(--l-fg) transition-colors duration-150 hover:bg-(--l-surface) disabled:opacity-50"
                        >
                          <span>
                            {pendingPlan === plan.id
                              ? "Redirecting…"
                              : `New ${plan.name} pass`}
                          </span>
                          <ArrowRight
                            className="h-3.5 w-3.5"
                            strokeWidth={1.6}
                          />
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={checkoutDisabled}
                          onClick={() => {
                            setErrorMessage(null);
                            setConfirmation({ planId: plan.id, currency });
                          }}
                          className={`flex h-10 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-medium transition-opacity duration-150 disabled:opacity-50 ${
                            isBuilder
                              ? "bg-(--l-btn-bg) text-(--l-btn-fg) hover:opacity-90"
                              : "border border-(--l-border) bg-(--l-surface) text-(--l-fg) hover:bg-(--l-surface-3)"
                          }`}
                        >
                          <span>
                            {pendingPlan === plan.id
                              ? "Redirecting…"
                              : `Get ${plan.name} pass`}
                          </span>
                          <ArrowRight
                            className="h-3.5 w-3.5"
                            strokeWidth={1.6}
                          />
                        </button>
                      )}
                    </div>

                    <div className="my-6 border-t border-(--l-border-subtle)" />

                    <ul className="space-y-3 text-[13px] leading-snug text-(--l-fg-2)">
                      {bullets.map((line) => (
                        <li key={line} className="flex items-start gap-2.5">
                          <Check
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-(--l-fg-3)"
                            strokeWidth={1.75}
                          />
                          <span>{line}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Quiet single-row footer bar inside the grid */}
          <div className="flex flex-col items-start justify-between gap-3 border-t border-(--l-border) bg-(--l-surface-3) px-6 py-4 text-xs text-(--l-fg-2) sm:flex-row sm:items-center">
            <span>
              Cloud workspaces and models share one balance. Extra VM hours draw
              from your credit at{" "}
              {formatMoney(overflowRates.standardCentsPerHour, currency)}/hr (
              {formatMoney(overflowRates.heavyCentsPerHour, currency)}/hr on 2
              vCPU, {formatMoney(overflowRates.ultraCentsPerHour, currency)}/hr
              on 4 vCPU).
            </span>
            <Link
              href="/compare"
              className="inline-flex shrink-0 items-center gap-1 font-medium text-(--l-fg) underline decoration-(--l-border) underline-offset-4 transition-colors hover:decoration-(--l-fg)"
            >
              <span>Compare with other agents</span>
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
            </Link>
          </div>
        </section>

        {/* Full Feature Matrix */}
        <PricingMatrix
          visiblePlans={visiblePlans}
          cadence={cadence}
          currency={currency}
          formatPlanPrice={(plan) => formatPlanDisplayPrice(plan, currency)}
          formatPrice={(cents) => formatMoney(cents, currency)}
          getFlashStretchLabel={getFlashStretchLabel}
          overflowRates={overflowRates}
        />
      </main>

      <LandingFooter />
    </div>
  );
}
