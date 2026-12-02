"use client";

import { ArrowRight, Check } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { LandingFooter } from "@/components/landing/footer";
import { LandingNav } from "@/components/landing/nav";
import { formatUsdCents } from "@/lib/format-usd";
import {
  buildPricingLoginRedirectUrl,
  parsePricingSubscribeIntent,
} from "./pricing-auth-redirect";

export interface PlanRow {
  id: string;
  name: string;
  priceUsdCents: number;
  creditGrantCents: number;
  modelAccess: "starter-only" | "all";
}

interface BillingMeResponse {
  plan: string;
  planName: string;
  creditBalanceCents: number;
  creditGrantCents: number;
}

const PLAN_SUMMARY: Record<string, string> = {
  free: "Start building with a trial credit and a shared cloud sandbox",
  plus: "All models and 2x monthly credit value on a shared sandbox",
  entry: "Dedicated 2 vCPU sandboxes with 14-day snapshots and 2.8x credit",
};

const PLAN_FEATURES: Record<string, readonly string[]> = {
  free: [
    "$1.00 starter credit, no card required",
    "Unlimited chats",
    "1 shared cloud sandbox (1 vCPU / 4 GiB)",
    "Starter coding models",
  ],
  plus: [
    "$6.00 monthly AI credit (2x value)",
    "Unlimited chats",
    "1 shared cloud sandbox (1 vCPU / 4 GiB)",
    "All available models",
  ],
  entry: [
    "$28.00 monthly AI credit (2.8x value)",
    "Unlimited chats",
    "Up to 3 dedicated sandboxes (2 vCPU / 8 GiB)",
    "Automatic 14-day sandbox snapshots",
    "All available models",
  ],
};

const COMPARISON_ROWS: ReadonlyArray<{
  label: string;
  free: string;
  plus: string;
  entry: string;
}> = [
  { label: "Price", free: "$0", plus: "$3 / mo", entry: "$10 / mo" },
  {
    label: "Included credit",
    free: "$1.00 one-time",
    plus: "$6.00 / mo",
    entry: "$28.00 / mo",
  },
  {
    label: "Chats",
    free: "Unlimited",
    plus: "Unlimited",
    entry: "Unlimited",
  },
  {
    label: "Cloud sandboxes",
    free: "1 shared (1 vCPU)",
    plus: "1 shared (1 vCPU)",
    entry: "3 dedicated (2 vCPU)",
  },
  {
    label: "Project parallelism",
    free: "Shared sandbox",
    plus: "Shared sandbox",
    entry: "1 sandbox per project",
  },
  {
    label: "Idle snapshots",
    free: "None",
    plus: "None",
    entry: "14-day retention",
  },
  {
    label: "Models",
    free: "Starter models",
    plus: "All models",
    entry: "All models",
  },
];

export function PlansCatalog({ initialPlans }: { initialPlans: PlanRow[] }) {
  const [plans, setPlans] = useState<PlanRow[]>(initialPlans);
  const [pendingPlan, setPendingPlan] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [me, setMe] = useState<BillingMeResponse | null | undefined>(undefined);
  const [entryModalOpen, setEntryModalOpen] = useState(false);
  const [selectedEntryMode, setSelectedEntryMode] = useState<
    "rolling" | "fixed"
  >("rolling");
  const [highlightedPlanId, setHighlightedPlanId] = useState<string | null>(
    null,
  );
  const handledReturnIntentRef = useRef(false);

  useEffect(() => {
    fetch("/api/billing/plans")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (Array.isArray(data?.plans) && data.plans.length > 0) {
          setPlans(data.plans);
        }
      })
      .catch(() => {});

    fetch("/api/billing/me")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => setMe(data))
      .catch(() => setMe(null));
  }, []);

  useEffect(() => {
    if (handledReturnIntentRef.current || me === undefined || me === null) {
      return;
    }
    const intent = parsePricingSubscribeIntent(window.location.search);
    if (!intent.planId) {
      return;
    }

    handledReturnIntentRef.current = true;
    window.history.replaceState({}, "", "/pricing");

    if (me.plan === intent.planId) {
      return;
    }

    setHighlightedPlanId(intent.planId);
    if (intent.planId === "entry") {
      if (intent.windowMode) {
        setSelectedEntryMode(intent.windowMode);
      }
      setEntryModalOpen(true);
    }
  }, [me]);

  async function handleSubscribe(
    planId: string,
    windowMode?: "rolling" | "fixed",
  ) {
    if (planId === "free") {
      window.location.href = me ? "/chats" : "/login";
      return;
    }
    if (me === null) {
      setPendingPlan(planId);
      window.location.href = buildPricingLoginRedirectUrl(planId, windowMode);
      return;
    }
    if (planId === "entry" && !windowMode) {
      setEntryModalOpen(true);
      return;
    }
    setEntryModalOpen(false);
    setErrorMessage(null);
    setPendingPlan(planId);
    try {
      const res = await fetch("/api/billing/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          planId,
          ...(windowMode ? { windowMode } : {}),
        }),
      });
      if (res.status === 401) {
        window.location.href = buildPricingLoginRedirectUrl(planId, windowMode);
        return;
      }
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error ?? "Checkout failed");
      }
      if (data.updated) {
        window.location.reload();
        return;
      }
      window.location.href = data.checkoutUrl;
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Checkout failed");
      setPendingPlan(null);
    }
  }

  return (
    <div className="landing min-h-dvh bg-(--l-bg) text-(--l-fg)">
      <LandingNav showSignIn />

      <main className="mx-auto max-w-[1120px] px-4 pt-28 pb-20 sm:px-6 sm:pt-36 lg:px-8">
        <header className="max-w-2xl">
          <h1 className="text-3xl font-semibold tracking-tight sm:text-5xl">
            Simple credit pricing
          </h1>
          <p className="mt-4 text-base leading-relaxed text-(--l-fg-2)">
            Pay for actual model usage at cost — $1 in credit equals $1 of
            usage. Unlimited chats on every plan, billed in USD and payable in
            your local currency.
          </p>
          <div className="mt-4">
            <Link
              href="/model"
              className="inline-flex items-center gap-1.5 text-sm font-medium text-(--l-fg) underline decoration-(--l-fg-3) underline-offset-4 transition-colors hover:decoration-(--l-fg)"
            >
              View model rates
              <ArrowRight className="size-3.5" strokeWidth={1.5} />
            </Link>
          </div>
        </header>

        {errorMessage && (
          <p className="mt-6 text-sm text-red-500">{errorMessage}</p>
        )}

        {me && (
          <div className="mt-8 flex flex-col justify-between gap-3 rounded-xl border border-(--l-border) bg-(--l-surface) px-5 py-3.5 sm:flex-row sm:items-center">
            <p className="text-sm text-(--l-fg-2)">
              Current plan:{" "}
              <span className="font-medium text-(--l-fg)">{me.planName}</span>
            </p>
            <Link
              href="/settings/billing"
              className="inline-flex items-center gap-1 text-sm font-medium text-(--l-fg) underline decoration-(--l-fg-3) underline-offset-4 transition-colors hover:decoration-(--l-fg)"
            >
              Manage billing
              <ArrowRight className="size-3.5" strokeWidth={1.5} />
            </Link>
          </div>
        )}

        {/* Plan cards */}
        <section aria-label="Plans" className="mt-12 grid gap-4 md:grid-cols-3">
          {plans.map((plan) => {
            const isCurrent = me?.plan === plan.id;
            const isBuilder = plan.id === "entry";
            const isHighlighted = highlightedPlanId === plan.id;
            const features = PLAN_FEATURES[plan.id] ?? [];

            return (
              <div
                key={plan.id}
                className={`flex flex-col justify-between rounded-xl border bg-(--l-surface) p-6 transition-colors ${
                  isBuilder || isCurrent || isHighlighted
                    ? "border-(--l-fg)/60"
                    : "border-(--l-border)"
                }`}
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-base font-medium text-(--l-fg)">
                      {plan.name}
                    </h2>
                    {isCurrent ? (
                      <span className="text-xs font-medium text-(--l-fg-2)">
                        Current
                      </span>
                    ) : (
                      <span className="font-mono text-xs text-(--l-fg-3) tabular-nums">
                        {formatUsdCents(plan.creditGrantCents)} credit
                      </span>
                    )}
                  </div>

                  <div className="mt-4 flex items-baseline gap-1">
                    <span className="text-3xl font-semibold tracking-tight tabular-nums">
                      {formatUsdCents(plan.priceUsdCents)}
                    </span>
                    <span className="text-sm text-(--l-fg-3)">/ month</span>
                  </div>

                  <p className="mt-3 text-sm leading-relaxed text-(--l-fg-2)">
                    {PLAN_SUMMARY[plan.id]}
                  </p>

                  <ul className="mt-6 space-y-2.5 border-t border-(--l-border) pt-5 text-sm text-(--l-fg-2)">
                    {features.map((feature) => (
                      <li key={feature} className="flex items-start gap-2.5">
                        <Check
                          className="mt-0.5 size-4 shrink-0 text-(--l-fg-3)"
                          strokeWidth={1.5}
                        />
                        <span>{feature}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="mt-8">
                  <button
                    type="button"
                    disabled={isCurrent || pendingPlan !== null}
                    onClick={() => handleSubscribe(plan.id)}
                    className={`w-full rounded-lg px-4 py-2.5 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                      isBuilder
                        ? "bg-(--l-fg) text-(--l-bg) hover:opacity-90"
                        : "border border-(--l-border) bg-transparent text-(--l-fg) hover:bg-(--l-surface-2)"
                    }`}
                  >
                    {isCurrent
                      ? "Current plan"
                      : pendingPlan === plan.id
                        ? "Redirecting..."
                        : plan.id === "free"
                          ? "Start free"
                          : `Choose ${plan.name}`}
                  </button>
                </div>
              </div>
            );
          })}
        </section>

        {/* Clean comparison table */}
        <section aria-label="Plan comparison" className="mt-16">
          <h2 className="text-lg font-medium tracking-tight text-(--l-fg)">
            Compare plans
          </h2>
          <div className="mt-4 overflow-x-auto rounded-xl border border-(--l-border)">
            <table className="w-full min-w-[560px] border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-(--l-border) bg-(--l-surface)">
                  <th className="px-4 py-3 font-medium text-(--l-fg-2)">
                    Feature
                  </th>
                  <th className="px-4 py-3 font-medium text-(--l-fg)">Free</th>
                  <th className="px-4 py-3 font-medium text-(--l-fg)">Plus</th>
                  <th className="px-4 py-3 font-medium text-(--l-fg)">
                    Builder
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-(--l-border)">
                {COMPARISON_ROWS.map((row) => (
                  <tr key={row.label} className="bg-(--l-bg)">
                    <td className="px-4 py-3 text-(--l-fg-2)">{row.label}</td>
                    <td className="px-4 py-3 tabular-nums text-(--l-fg)">
                      {row.free}
                    </td>
                    <td className="px-4 py-3 tabular-nums text-(--l-fg)">
                      {row.plus}
                    </td>
                    <td className="px-4 py-3 font-medium tabular-nums text-(--l-fg)">
                      {row.entry}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </main>

      {/* Builder window-mode modal */}
      {entryModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <div className="w-full max-w-md rounded-xl border border-(--l-border) bg-(--l-surface) p-6">
            <h3 className="text-base font-medium text-(--l-fg)">
              Choose your Builder usage pace
            </h3>
            <p className="mt-1.5 text-sm text-(--l-fg-2)">
              Both options include the full $28.00 monthly credit grant.
            </p>

            <div className="mt-5 space-y-2.5">
              <button
                type="button"
                onClick={() => setSelectedEntryMode("rolling")}
                className={`w-full rounded-lg border p-3.5 text-left transition-colors ${
                  selectedEntryMode === "rolling"
                    ? "border-(--l-fg) bg-(--l-surface-2)"
                    : "border-(--l-border)"
                }`}
              >
                <div className="text-sm font-medium text-(--l-fg)">
                  Rolling windows
                </div>
                <div className="mt-0.5 text-xs text-(--l-fg-2)">
                  $6 per 5h window and $14 per 7d window — smooth daily usage
                </div>
              </button>
              <button
                type="button"
                onClick={() => setSelectedEntryMode("fixed")}
                className={`w-full rounded-lg border p-3.5 text-left transition-colors ${
                  selectedEntryMode === "fixed"
                    ? "border-(--l-fg) bg-(--l-surface-2)"
                    : "border-(--l-border)"
                }`}
              >
                <div className="text-sm font-medium text-(--l-fg)">
                  Fixed monthly pool
                </div>
                <div className="mt-0.5 text-xs text-(--l-fg-2)">
                  Use your credit grant at any pace throughout the month
                </div>
              </button>
            </div>

            <div className="mt-6 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEntryModalOpen(false)}
                className="rounded-lg border border-(--l-border) px-4 py-2 text-sm font-medium text-(--l-fg-2) transition-colors hover:text-(--l-fg)"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => handleSubscribe("entry", selectedEntryMode)}
                className="rounded-lg bg-(--l-fg) px-4 py-2 text-sm font-medium text-(--l-bg) transition-opacity hover:opacity-90"
              >
                Continue to checkout
              </button>
            </div>
          </div>
        </div>
      )}

      <LandingFooter />
    </div>
  );
}
