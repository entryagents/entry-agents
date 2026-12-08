"use client";

import { ArrowRight, Check, Clock, Percent } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { LandingFooter } from "@/components/landing/footer";
import { LandingNav } from "@/components/landing/nav";
import { formatUsdCents } from "@/lib/format-usd";
import {
  buildPricingLoginRedirectUrl,
  parsePricingSubscribeIntent,
} from "./pricing-auth-redirect";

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
  creditGrantCents: number;
  modelAccess: "starter-only" | "all";
  dailyPromptLimit?: number | null;
  backgroundRunLabel: string;
  maxConcurrentVms: number;
  sandboxHoursCap: number;
  snapshotRetentionDays: number;
  heavyVmAllowed?: boolean;
  overflowAllowed?: boolean;
  deals?: PlanDealBadge[];
}

interface BillingMeResponse {
  plan: string;
  planName: string;
  creditBalanceCents: number;
  creditGrantCents: number;
}

const TIER_SUBTITLE: Record<PlanRow["tier"], string> = {
  free: "Try Entry with starter credit, 2h Linux VM, and :free models",
  sprint: "All models, 6h–12h included VM hours, and 4-hour background runs",
  builder: "3 concurrent VMs, 10h–20h included VM hours, and 16-hour runs",
  scale: "6 concurrent VMs, opt-in 2 vCPU / 4 GiB Heavy VMs, and 24-hour runs",
};

function getFlashStretchLabel(plan: PlanRow): string {
  const flashDeals = (plan.deals ?? []).filter(
    (d) => d.category === "flash" && d.stretchMultiplier > 1,
  );
  if (flashDeals.length > 0) {
    const maxStretch = Math.max(...flashDeals.map((d) => d.stretchMultiplier));
    return `${maxStretch}x Flash stretch`;
  }
  const anyStretch = (plan.deals ?? []).filter((d) => d.stretchMultiplier > 1);
  if (anyStretch.length > 0) {
    const maxStretch = Math.max(...anyStretch.map((d) => d.stretchMultiplier));
    return `Up to ${maxStretch}x model stretch`;
  }
  return "Standard rate (1x)";
}

function getLiveDealsStripSummary(plans: PlanRow[]): {
  stretchedLabel: string | null;
  hasFreeModels: boolean;
} {
  const stretchedModels = new Map<
    string,
    { label: string; min: number; max: number }
  >();
  let hasFreeModels = false;

  for (const plan of plans) {
    for (const deal of plan.deals ?? []) {
      if (deal.stretchMultiplier === 0) {
        hasFreeModels = true;
      } else if (deal.stretchMultiplier > 1) {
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

  if (stretchedModels.size === 0) {
    return { stretchedLabel: null, hasFreeModels };
  }

  const entries = Array.from(stretchedModels.values());
  const globalMin = Math.min(...entries.map((e) => e.min));
  const globalMax = Math.max(...entries.map((e) => e.max));
  const names = entries.slice(0, 3).map((e) => e.label);
  const nameText =
    entries.length > 3
      ? `${names.join(", ")} +${entries.length - 3} more`
      : names.join(" & ");
  const rangeText =
    globalMin === globalMax
      ? `${globalMax}x stretch`
      : `${globalMin}x–${globalMax}x stretch`;

  return {
    stretchedLabel: `${nameText}: ${rangeText}`,
    hasFreeModels,
  };
}

function getPlanBullets(plan: PlanRow): string[] {
  const baseCredit = formatUsdCents(plan.creditGrantCents);
  const hasFree = (plan.deals ?? []).some((d) => d.stretchMultiplier === 0);
  const vmLine =
    plan.tier === "scale"
      ? `${plan.maxConcurrentVms} concurrent VMs · 2 vCPU / 4 GiB Heavy toggle`
      : plan.maxConcurrentVms === 1
        ? "1 active Linux VM (1 vCPU / 2 GiB)"
        : `${plan.maxConcurrentVms} concurrent Linux VMs (1 vCPU / 2 GiB)`;
  const sandboxHoursLine =
    plan.tier === "free"
      ? `${plan.sandboxHoursCap}h included VM hours (hard cap)`
      : `${plan.sandboxHoursCap}h included VM hours + $0.12/hr balance overflow`;

  const bullets = [
    plan.tier === "free"
      ? `${baseCredit} starter credit · ${plan.dailyPromptLimit ?? 5} daily prompts`
      : `${baseCredit} base credit (100% of plan price)`,
    hasFree
      ? `${getFlashStretchLabel(plan)} · :free models at $0`
      : getFlashStretchLabel(plan),
    vmLine,
    sandboxHoursLine,
    `Background runs up to ${plan.backgroundRunLabel}`,
    `${plan.snapshotRetentionDays}-day R2 workspace snapshots`,
  ];
  if (plan.id === "builder_monthly") {
    bullets.push("25% weekly pacing · 20% 5-hour burst cap");
  } else if (plan.tier === "scale") {
    bullets.push("No weekly lock · 35% 5-hour burst cap");
  }
  return bullets;
}

export function PlansCatalog({ initialPlans }: { initialPlans: PlanRow[] }) {
  const [plans, setPlans] = useState<PlanRow[]>(initialPlans);
  const [cadence, setCadence] = useState<"weekly" | "monthly">("monthly");
  const [pendingPlan, setPendingPlan] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [me, setMe] = useState<BillingMeResponse | null | undefined>(undefined);
  const handledReturnIntentRef = useRef(false);

  useEffect(() => {
    fetch("/api/billing/plans", { cache: "no-store" })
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

  const startCheckout = async (planId: string) => {
    if (me === null) {
      window.location.href = buildPricingLoginRedirectUrl(planId);
      return;
    }
    setPendingPlan(planId);
    setErrorMessage(null);
    try {
      const res = await fetch("/api/billing/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planId }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        checkoutUrl?: string;
        error?: string;
      };
      if (!res.ok || !json.checkoutUrl) {
        throw new Error(json.error ?? `Checkout failed (HTTP ${res.status})`);
      }
      window.location.href = json.checkoutUrl;
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Could not start checkout",
      );
      setPendingPlan(null);
    }
  };

  useEffect(() => {
    if (handledReturnIntentRef.current || me === undefined || me === null) {
      return;
    }
    const intent = parsePricingSubscribeIntent(window.location.search);
    if (!intent.planId) return;
    handledReturnIntentRef.current = true;
    void startCheckout(intent.planId);
  });

  const visiblePlans = plans.filter(
    (p) => p.cadence === "free" || p.cadence === cadence,
  );
  const liveDealsSummary = getLiveDealsStripSummary(plans);

  const cycleSuffix = cadence === "weekly" ? "/ 7d" : "/ 28d";

  return (
    <div className="min-h-screen bg-background text-foreground">
      <LandingNav />

      <main className="mx-auto max-w-6xl px-4 py-12 sm:px-6 lg:py-16">
        {/* Header + Cadence Toggle */}
        <div className="flex flex-col gap-6 sm:flex-row sm:items-end sm:justify-between">
          <div className="max-w-xl space-y-2">
            <h1 className="text-3xl font-medium tracking-tight text-foreground sm:text-4xl">
              Pricing
            </h1>
            <p className="text-sm leading-relaxed text-muted-foreground sm:text-base">
              Every paid plan includes 100% of its price as base credit, plus
              active model stretch deals and never-expiring Extra Credits.
            </p>
          </div>

          <div
            className="inline-flex w-fit items-center rounded-lg border border-border bg-muted/40 p-1"
            role="tablist"
            aria-label="Billing cadence"
          >
            <button
              type="button"
              role="tab"
              aria-selected={cadence === "weekly"}
              onClick={() => setCadence("weekly")}
              className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors ${
                cadence === "weekly"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Weekly (7 days)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={cadence === "monthly"}
              onClick={() => setCadence("monthly")}
              className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors ${
                cadence === "monthly"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Monthly (28 days)
            </button>
          </div>
        </div>

        {/* Active Model Deals Strip (100% live from admin deals config) */}
        <div className="mt-6 flex flex-wrap items-center gap-x-6 gap-y-2 rounded-xl border border-border/80 bg-muted/20 px-4 py-3 text-xs text-muted-foreground tabular-nums">
          <div className="inline-flex items-center gap-1.5 font-medium text-foreground">
            <Percent className="h-3.5 w-3.5 text-muted-foreground" />
            <span>Active model deals</span>
          </div>
          {liveDealsSummary.stretchedLabel && (
            <span>{liveDealsSummary.stretchedLabel}</span>
          )}
          {liveDealsSummary.hasFreeModels && (
            <span>:free models billed at $0.00</span>
          )}
          <span>Extra Credits never expire and bypass pacing limits</span>
        </div>

        {errorMessage && (
          <div className="mt-4 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-2.5 text-xs text-destructive">
            {errorMessage}
          </div>
        )}

        {/* 4 Plan Cards */}
        <div className="mt-8 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-4">
          {visiblePlans.map((plan) => {
            const isBuilder = plan.tier === "builder";
            const isCurrent = me?.plan === plan.id;
            const bullets = getPlanBullets(plan);

            return (
              <div
                key={plan.id}
                className={`flex flex-col justify-between rounded-2xl border p-6 ${
                  isBuilder
                    ? "border-foreground/30 bg-card shadow-xs"
                    : "border-border/80 bg-card"
                }`}
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-base font-medium text-foreground">
                      {plan.name}
                    </h2>
                    {isBuilder && (
                      <span className="text-xs font-medium text-muted-foreground">
                        Popular
                      </span>
                    )}
                  </div>

                  <div className="mt-3 flex items-baseline gap-1 tabular-nums">
                    <span className="text-3xl font-medium tracking-tight text-foreground">
                      {formatUsdCents(plan.priceUsdCents)}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {plan.cadence === "free" ? "forever" : cycleSuffix}
                    </span>
                  </div>

                  <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                    {TIER_SUBTITLE[plan.tier]}
                  </p>

                  <div className="mt-4 flex items-center gap-1.5 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5 text-xs text-foreground tabular-nums">
                    <Clock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <span>Background runs: {plan.backgroundRunLabel}</span>
                  </div>

                  <ul className="mt-5 space-y-2.5 text-xs text-muted-foreground">
                    {bullets.map((line) => (
                      <li key={line} className="flex items-start gap-2">
                        <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-foreground" />
                        <span>{line}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="mt-6">
                  {plan.tier === "free" ? (
                    <Link
                      href={me ? "/chats" : "/login"}
                      className="flex h-9 w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                    >
                      <span>{me ? "Open workspace" : "Start free"}</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Link>
                  ) : isCurrent ? (
                    <Link
                      href="/settings/billing"
                      className="flex h-9 w-full items-center justify-center rounded-lg border border-border bg-muted/40 px-3 text-xs font-medium text-muted-foreground"
                    >
                      Current plan
                    </Link>
                  ) : (
                    <button
                      type="button"
                      disabled={pendingPlan !== null}
                      onClick={() => void startCheckout(plan.id)}
                      className={`flex h-9 w-full items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-medium transition-opacity disabled:opacity-50 ${
                        isBuilder
                          ? "bg-foreground text-background hover:opacity-90"
                          : "border border-border bg-background text-foreground hover:bg-muted"
                      }`}
                    >
                      <span>
                        {pendingPlan === plan.id
                          ? "Redirecting..."
                          : `Choose ${plan.name}`}
                      </span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Comparison Table */}
        <section className="mt-12 rounded-2xl border border-border/80 bg-card">
          <div className="border-b border-border/80 px-6 py-4">
            <h2 className="text-sm font-medium text-foreground">
              Compare plans ({cadence === "weekly" ? "7-day" : "28-day"} cycle)
            </h2>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-border/60 text-muted-foreground">
                  <th className="px-6 py-3 font-medium">Feature</th>
                  {visiblePlans.map((p) => (
                    <th key={p.id} className="px-4 py-3 font-medium">
                      {p.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50 tabular-nums">
                <tr>
                  <td className="px-6 py-3 text-muted-foreground">Price</td>
                  {visiblePlans.map((p) => (
                    <td
                      key={p.id}
                      className="px-4 py-3 font-medium text-foreground"
                    >
                      {formatUsdCents(p.priceUsdCents)}
                      {p.cadence === "free" ? "" : ` ${cycleSuffix}`}
                    </td>
                  ))}
                </tr>
                <tr>
                  <td className="px-6 py-3 text-muted-foreground">
                    Base credit balance
                  </td>
                  {visiblePlans.map((p) => (
                    <td key={p.id} className="px-4 py-3 text-foreground">
                      {formatUsdCents(p.creditGrantCents)}
                    </td>
                  ))}
                </tr>
                <tr>
                  <td className="px-6 py-3 text-muted-foreground">
                    Flash stretch
                  </td>
                  {visiblePlans.map((p) => (
                    <td key={p.id} className="px-4 py-3 text-foreground">
                      {getFlashStretchLabel(p)}
                    </td>
                  ))}
                </tr>
                <tr>
                  <td className="px-6 py-3 text-muted-foreground">
                    Background chat run limit
                  </td>
                  {visiblePlans.map((p) => (
                    <td key={p.id} className="px-4 py-3 text-foreground">
                      {p.backgroundRunLabel}
                    </td>
                  ))}
                </tr>
                <tr>
                  <td className="px-6 py-3 text-muted-foreground">
                    Concurrent active VMs
                  </td>
                  {visiblePlans.map((p) => (
                    <td key={p.id} className="px-4 py-3 text-foreground">
                      {p.maxConcurrentVms}
                    </td>
                  ))}
                </tr>
                <tr>
                  <td className="px-6 py-3 text-muted-foreground">
                    VM compute spec
                  </td>
                  {visiblePlans.map((p) => (
                    <td key={p.id} className="px-4 py-3 text-foreground">
                      {p.tier === "scale"
                        ? "1 vCPU / 2 GiB (opt-in 2 vCPU / 4 GiB)"
                        : "1 vCPU / 2 GiB"}
                    </td>
                  ))}
                </tr>
                <tr>
                  <td className="px-6 py-3 text-muted-foreground">
                    Included sandbox hours ($0)
                  </td>
                  {visiblePlans.map((p) => (
                    <td key={p.id} className="px-4 py-3 text-foreground">
                      {p.sandboxHoursCap} hrs
                    </td>
                  ))}
                </tr>
                <tr>
                  <td className="px-6 py-3 text-muted-foreground">
                    Sandbox overflow (no separate bill)
                  </td>
                  {visiblePlans.map((p) => (
                    <td key={p.id} className="px-4 py-3 text-foreground">
                      {p.tier === "free"
                        ? "Hard cap (virtual_bash stays free)"
                        : p.tier === "scale"
                          ? "$0.12/hr (1 vCPU) · $0.24/hr (2 vCPU) from balance"
                          : "$0.12/hr from existing balance"}
                    </td>
                  ))}
                </tr>
                <tr>
                  <td className="px-6 py-3 text-muted-foreground">
                    R2 workspace snapshots
                  </td>
                  {visiblePlans.map((p) => (
                    <td key={p.id} className="px-4 py-3 text-foreground">
                      {p.snapshotRetentionDays} days
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        {/* Link to standalone /compare page */}
        <div className="mt-8 flex flex-col items-start justify-between gap-4 rounded-2xl border border-border/80 bg-muted/20 px-6 py-5 sm:flex-row sm:items-center">
          <div className="space-y-1">
            <p className="text-sm font-medium text-foreground">
              Comparing cloud coding agents
            </p>
            <p className="text-xs text-muted-foreground">
              See how Entry Agents compares against Tembo, RepoBird, Kilo Code,
              and AWS Kiro on pricing, VM billing, and background run duration.
            </p>
          </div>
          <Link
            href="/compare"
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-background px-3.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
          >
            <span>Compare Entry Agents vs. other cloud coding agents</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>
      </main>

      <LandingFooter />
    </div>
  );
}
