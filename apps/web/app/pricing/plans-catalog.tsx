"use client";

import {
  ArrowRight,
  Check,
  Clock,
  Cpu,
  Layers,
  Percent,
  Plus,
  Wallet,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { LandingFooter } from "@/components/landing/footer";
import { LandingNav } from "@/components/landing/nav";
import { formatUsdCents } from "@/lib/format-usd";
import {
  buildPricingLoginRedirectUrl,
  parsePricingSubscribeIntent,
} from "./pricing-auth-redirect";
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
  free: "Explore Entry with starter credit, 2h Linux VM, and :free models",
  sprint: "Ship fast with all frontier models, Flash stretch, and 4h runs",
  builder: "Parallel work across 3 Linux VMs with 16h background runs",
  scale: "6 concurrent VMs, opt-in 2 vCPU / 4 GiB Heavy VMs, and 24h runs",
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
    return `Up to ${maxStretch}x stretch`;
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
    stretchedLabel: `${nameText} (${rangeText})`,
    hasFreeModels,
  };
}

function getPlanBullets(plan: PlanRow): string[] {
  const baseCredit = formatUsdCents(plan.creditGrantCents);
  const hasFree = (plan.deals ?? []).some((d) => d.stretchMultiplier === 0);

  const bullets = [
    plan.tier === "free"
      ? `${baseCredit} starter credit · ${plan.dailyPromptLimit ?? 5} prompts/day`
      : `${baseCredit} model credit (100% pass-through)`,
    hasFree
      ? `${getFlashStretchLabel(plan)} · :free at $0`
      : getFlashStretchLabel(plan),
    plan.tier === "scale"
      ? "Opt-in 2 vCPU / 4 GiB Heavy VM toggle"
      : "1 vCPU / 2 GiB isolated Linux VM",
    plan.tier === "free"
      ? `${plan.sandboxHoursCap}h included VM cap · virtual_bash $0`
      : `${plan.sandboxHoursCap}h included VM + $0.12/hr balance overflow`,
    `${plan.snapshotRetentionDays}-day R2 workspace snapshots`,
  ];

  if (plan.id === "builder_monthly") {
    bullets.push("25% weekly pacing · 20% 5h burst");
  } else if (plan.tier === "scale") {
    bullets.push("No weekly lock · 35% 5h burst");
  }

  return bullets;
}

function GridCrosshair({ className }: { className: string }) {
  return (
    <Plus
      className={`pointer-events-none absolute h-3.5 w-3.5 text-muted-foreground/45 ${className}`}
      strokeWidth={1.5}
      aria-hidden="true"
    />
  );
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

      <main className="mx-auto max-w-6xl px-4 py-12 sm:px-6 lg:py-20">
        {/* Architectural Header + Cadence Switcher */}
        <header className="flex flex-col gap-8 pb-10 lg:flex-row lg:items-end lg:justify-between">
          <div className="max-w-2xl space-y-3">
            <h1 className="text-3xl font-medium tracking-tight text-foreground sm:text-5xl">
              Predictable pricing for cloud coding agents
            </h1>
            <p className="text-sm leading-relaxed text-muted-foreground sm:text-base">
              100% of every paid plan goes straight into your model credit
              balance. Isolated Linux VMs are included, with automatic balance
              overflow and zero separate VM bills.
            </p>
          </div>

          <div className="flex flex-col items-start gap-2 lg:items-end">
            <div
              className="inline-flex items-center rounded-lg border border-border/80 bg-muted/40 p-1"
              role="tablist"
              aria-label="Billing cadence"
            >
              <button
                type="button"
                role="tab"
                aria-selected={cadence === "weekly"}
                onClick={() => setCadence("weekly")}
                className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors duration-150 ${
                  cadence === "weekly"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Weekly · 7d
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={cadence === "monthly"}
                onClick={() => setCadence("monthly")}
                className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors duration-150 ${
                  cadence === "monthly"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <span>Monthly · 28d</span>
                <span className="font-mono text-[11px] text-emerald-600 dark:text-emerald-400">
                  -33%
                </span>
              </button>
            </div>
            <p className="text-xs text-muted-foreground">
              Switch cadence or cancel anytime
            </p>
          </div>
        </header>

        {errorMessage ? (
          <div className="mb-6 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-xs text-destructive">
            {errorMessage}
          </div>
        ) : null}

        {/* Unified Vercel/Cloudflare-style 4-Column Architectural Hairline Grid */}
        <section
          aria-label="Plans"
          className="relative border border-border/80 bg-background"
        >
          <GridCrosshair className="-left-[7px] -top-[7px]" />
          <GridCrosshair className="-right-[7px] -top-[7px]" />
          <GridCrosshair className="-bottom-[7px] -left-[7px]" />
          <GridCrosshair className="-bottom-[7px] -right-[7px]" />

          {/* Top Live Deals & Billing Telemetry Bar */}
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-border/80 bg-muted/25 px-4 py-3 text-xs text-muted-foreground sm:px-6 tabular-nums">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5">
              <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                <Percent
                  className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400"
                  strokeWidth={1.75}
                />
                <span>Live model deals</span>
              </span>
              {liveDealsSummary.stretchedLabel ? (
                <span>{liveDealsSummary.stretchedLabel}</span>
              ) : null}
              {liveDealsSummary.hasFreeModels ? (
                <span>:free models at $0.00</span>
              ) : null}
            </div>
            <span className="text-muted-foreground">
              No separate sandbox bill · $0.12/hr overflow from balance
            </span>
          </div>

          {/* 4 Plan Columns */}
          <div className="grid grid-cols-1 divide-y divide-border/80 md:grid-cols-2 md:divide-y-0 lg:grid-cols-4 lg:divide-x">
            {visiblePlans.map((plan, index) => {
              const isBuilder = plan.tier === "builder";
              const isCurrent = me?.plan === plan.id;
              const bullets = getPlanBullets(plan);
              // On 2-column tablet (md), add crisp inner borders cleanly
              const mdBorderClass =
                index === 1
                  ? "md:border-l md:border-border/80 lg:border-l-0"
                  : index === 2
                    ? "md:border-t md:border-border/80 lg:border-t-0"
                    : index === 3
                      ? "md:border-l md:border-t md:border-border/80 lg:border-l-0 lg:border-t-0"
                      : "";

              return (
                <div
                  key={plan.id}
                  className={`relative flex flex-col justify-between p-6 ${
                    isBuilder ? "bg-muted/25" : "bg-background"
                  } ${mdBorderClass}`}
                >
                  {/* Crisp 2px top accent bar only on recommended Builder tier */}
                  {isBuilder ? (
                    <div
                      className="absolute inset-x-0 top-0 h-0.5 bg-emerald-500"
                      aria-hidden="true"
                    />
                  ) : null}

                  <div>
                    {/* Tier Header */}
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-base font-medium text-foreground">
                        {plan.name}
                      </h2>
                      {isBuilder ? (
                        <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                          Recommended
                        </span>
                      ) : plan.tier === "scale" ? (
                        <span className="font-mono text-[11px] text-muted-foreground">
                          2 vCPU opt-in
                        </span>
                      ) : null}
                    </div>

                    <p className="mt-2 min-h-[36px] text-xs leading-relaxed text-muted-foreground">
                      {TIER_SUBTITLE[plan.tier]}
                    </p>

                    {/* Price */}
                    <div className="mt-5 flex items-baseline gap-1.5 tabular-nums">
                      <span className="text-4xl font-medium tracking-tight text-foreground">
                        {formatUsdCents(plan.priceUsdCents)}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {plan.cadence === "free" ? "forever" : cycleSuffix}
                      </span>
                    </div>

                    {/* Primary CTA right below price (Vercel / Cloudflare pattern) */}
                    <div className="mt-5">
                      {plan.tier === "free" ? (
                        <Link
                          href={me ? "/chats" : "/login"}
                          className="flex h-9 w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted"
                        >
                          <span>{me ? "Open workspace" : "Start free"}</span>
                          <ArrowRight
                            className="h-3.5 w-3.5"
                            strokeWidth={1.75}
                          />
                        </Link>
                      ) : isCurrent ? (
                        <Link
                          href="/settings/billing"
                          className="flex h-9 w-full items-center justify-center rounded-lg border border-border bg-muted/50 px-3 text-xs font-medium text-muted-foreground"
                        >
                          Current plan
                        </Link>
                      ) : (
                        <button
                          type="button"
                          disabled={pendingPlan !== null}
                          onClick={() => void startCheckout(plan.id)}
                          className={`flex h-9 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-medium transition-opacity duration-150 disabled:opacity-50 ${
                            isBuilder
                              ? "bg-foreground text-background hover:opacity-90"
                              : "border border-border bg-background text-foreground hover:bg-muted"
                          }`}
                        >
                          <span>
                            {pendingPlan === plan.id
                              ? "Redirecting…"
                              : `Choose ${plan.name}`}
                          </span>
                          <ArrowRight
                            className="h-3.5 w-3.5"
                            strokeWidth={1.75}
                          />
                        </button>
                      )}
                    </div>

                    {/* Compact 2x2 Key Specs Readout */}
                    <div className="mt-6 grid grid-cols-2 gap-px border border-border/70 bg-border/70 text-xs tabular-nums">
                      <div className="bg-background px-2.5 py-2">
                        <div className="text-[11px] text-muted-foreground">
                          Credit
                        </div>
                        <div className="mt-0.5 font-medium text-foreground">
                          {formatUsdCents(plan.creditGrantCents)}
                        </div>
                      </div>
                      <div className="bg-background px-2.5 py-2">
                        <div className="text-[11px] text-muted-foreground">
                          Active VMs
                        </div>
                        <div className="mt-0.5 font-medium text-foreground">
                          {plan.maxConcurrentVms}{" "}
                          {plan.maxConcurrentVms === 1 ? "VM" : "VMs"}
                        </div>
                      </div>
                      <div className="bg-background px-2.5 py-2">
                        <div className="text-[11px] text-muted-foreground">
                          Included VM
                        </div>
                        <div className="mt-0.5 font-medium text-foreground">
                          {plan.sandboxHoursCap} hrs
                        </div>
                      </div>
                      <div className="bg-background px-2.5 py-2">
                        <div className="text-[11px] text-muted-foreground">
                          Max run
                        </div>
                        <div className="mt-0.5 font-medium text-foreground">
                          {plan.backgroundRunLabel}
                        </div>
                      </div>
                    </div>

                    {/* Scannable Feature Bullets */}
                    <ul className="mt-6 space-y-2.5 text-xs text-muted-foreground">
                      {bullets.map((line) => (
                        <li key={line} className="flex items-start gap-2">
                          <Check
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-foreground"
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

          {/* Bottom 3-Column Infrastructure Guarantee Strip */}
          <div className="grid grid-cols-1 divide-y divide-border/80 border-t border-border/80 md:grid-cols-3 md:divide-x md:divide-y-0">
            <div className="flex items-start gap-3 p-5">
              <Wallet
                className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
                strokeWidth={1.5}
              />
              <div className="space-y-1">
                <div className="text-xs font-medium text-foreground">
                  No separate sandbox bill
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Included VM hours drain $0. Past that, overflow draws from
                  your existing balance at $0.12/hr (1 vCPU) or $0.24/hr (2
                  vCPU).
                </p>
              </div>
            </div>
            <div className="flex items-start gap-3 p-5">
              <Cpu
                className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
                strokeWidth={1.5}
              />
              <div className="space-y-1">
                <div className="text-xs font-medium text-foreground">
                  Instant virtual_bash + Linux VMs
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Lightweight shell steps run in-memory at 0 sandbox seconds.
                  Full Boxd Linux VMs boot on demand and snapshot to R2.
                </p>
              </div>
            </div>
            <div className="flex items-start gap-3 p-5">
              <Clock
                className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
                strokeWidth={1.5}
              />
              <div className="space-y-1">
                <div className="text-xs font-medium text-foreground">
                  Extra Credits never expire
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Top up anytime with $5 or $20 Extra Credits. They carry over
                  indefinitely and bypass weekly and 5-hour pacing windows.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* Categorized Full Comparison Matrix */}
        <PricingMatrix
          visiblePlans={visiblePlans}
          cadence={cadence}
          getFlashStretchLabel={getFlashStretchLabel}
        />

        {/* Bottom Split Band: Extra Credits + Standalone /compare Link */}
        <section className="mt-12 grid grid-cols-1 divide-y divide-border/80 border border-border/80 bg-background md:grid-cols-2 md:divide-x md:divide-y-0">
          <div className="flex flex-col justify-between gap-4 p-6">
            <div className="space-y-1.5">
              <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                <Layers
                  className="h-4 w-4 text-muted-foreground"
                  strokeWidth={1.5}
                />
                <span>Need burst capacity without upgrading</span>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Add $5 Extra Credits from Billing settings anytime. Zero
                processing fees, never expire, and usable for both frontier
                models and overflow sandbox compute.
              </p>
            </div>
            <div>
              <Link
                href={me ? "/settings/billing" : "/login"}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-background px-3.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted"
              >
                <span>{me ? "Manage Extra Credits" : "Sign in to top up"}</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
              </Link>
            </div>
          </div>

          <div className="flex flex-col justify-between gap-4 bg-muted/20 p-6">
            <div className="space-y-1.5">
              <div className="text-sm font-medium text-foreground">
                Comparing cloud coding agents
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                See how Entry Agents compares against Tembo, RepoBird, Kilo
                Code, and AWS Kiro on pricing, VM billing, concurrency, and
                background runs.
              </p>
            </div>
            <div>
              <Link
                href="/compare"
                className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-foreground px-3.5 text-xs font-medium text-background transition-opacity duration-150 hover:opacity-90"
              >
                <span>Compare Entry Agents vs. other cloud coding agents</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
              </Link>
            </div>
          </div>
        </section>
      </main>

      <LandingFooter />
    </div>
  );
}
