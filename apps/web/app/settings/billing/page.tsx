"use client";

import { ExternalLink, Info, Loader2, Plus } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import { EntryMark } from "@/components/entry-mark";
import {
  formatExpirationDate,
  useBillingMe,
} from "@/components/sidebar-billing-widget";
import { Button } from "@/components/ui/button";
import { useSession } from "@/hooks/use-session";
import { formatUsdCents } from "@/lib/format-usd";

const PLAN_MONTHLY_PRICE_CENTS: Record<string, number> = {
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
  const { data: billing, isLoading: isBillingLoading } = useBillingMe();
  const { session } = useSession();
  const [isCheckingOut, setIsCheckingOut] = useState<number | null>(null);
  const [isOpeningPortal, setIsOpeningPortal] = useState(false);
  const [showTopupPicker, setShowTopupPicker] = useState(false);

  const handleOpenPortal = async () => {
    setIsOpeningPortal(true);
    try {
      const res = await fetch("/api/billing/portal", { method: "POST" });
      const data = (await res.json().catch(() => null)) as {
        url?: string;
        error?: string;
      } | null;
      if (res.ok && data?.url) {
        window.location.href = data.url;
        return;
      }
      toast.error(
        data?.error ??
          "Could not open billing portal right now. Please try again.",
      );
    } catch {
      toast.error("Failed to connect to billing portal");
    } finally {
      setIsOpeningPortal(false);
    }
  };

  const isNgn = billing?.detectedCurrency === "NGN";

  const handleTopup = async (amountCents: number) => {
    setIsCheckingOut(amountCents);
    try {
      const res = await fetch("/api/billing/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          topupAmountCents: amountCents,
          currency: isNgn ? "NGN" : "USD",
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        checkoutUrl?: string;
        error?: string;
      } | null;
      if (!res.ok) {
        toast.error(data?.error ?? "Failed to create top-up checkout");
        return;
      }
      if (data?.checkoutUrl) {
        window.location.href = data.checkoutUrl;
      }
    } catch {
      toast.error("An unexpected error occurred starting checkout");
    } finally {
      setIsCheckingOut(null);
    }
  };

  if (isBillingLoading || !billing) {
    return <div className="py-8 text-sm text-muted-foreground">Loading…</div>;
  }

  const isPaidPlan = billing.plan !== "free";
  const isWeeklyPass = billing.plan.endsWith("_weekly");
  const priceCents = PLAN_MONTHLY_PRICE_CENTS[billing.plan] ?? 0;
  const planNairaPrices: Record<string, number> = {
    free: 0,
    sprint_weekly: 2000,
    sprint_monthly: 5500,
    builder_weekly: 4800,
    builder_monthly: 13500,
    scale_weekly: 11000,
    scale_monthly: 34000,
    plus: 5500,
    entry: 13500,
    pro: 27000,
    max: 34000,
  };
  const planPriceLabel = isNgn
    ? `₦${(planNairaPrices[billing.plan] ?? 0).toLocaleString("en-NG")}`
    : formatUsdCents(priceCents);
  const passCycleSuffix = !isPaidPlan
    ? "/ forever"
    : isWeeklyPass
      ? "/ 7-day pass"
      : "/ 30-day pass";
  const grantCents = billing.creditGrantCents ?? 0;
  const topUpBalanceCents = billing.topUpBalanceCents ?? 0;
  const giftedCreditCents = billing.giftedCreditCents ?? 0;
  const totalAvailableCents = Math.max(0, billing.creditBalanceCents);
  const planCreditCents =
    billing.planCreditCents ??
    (isPaidPlan
      ? Math.min(
          grantCents,
          Math.max(
            0,
            totalAvailableCents - topUpBalanceCents - giftedCreditCents,
          ),
        )
      : 0);
  const freeCreditCents =
    billing.freeCreditCents ??
    Math.max(
      0,
      totalAvailableCents -
        topUpBalanceCents -
        giftedCreditCents -
        planCreditCents,
    );
  const renewalDays = getDaysUntil(billing.expiresAt);
  const hasFutureRenewal = renewalDays !== null && Boolean(billing.expiresAt);
  const username = session?.user?.username ?? "entry-user";

  return (
    <div className="space-y-6 md:max-w-4xl">
      <h1 className="text-2xl font-semibold tracking-tight text-foreground md:text-xl">
        Billing
      </h1>

      {/* Current Plan Section */}
      <section className="space-y-2.5">
        <h2 className="text-sm font-medium text-muted-foreground">
          Current plan
        </h2>
        <div className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5 md:flex-row md:items-center md:justify-between">
          <div>
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="text-base font-semibold text-foreground">
                {billing.planName} {isPaidPlan ? "Pass" : "Plan"}
              </span>
              <span className="font-mono text-sm tabular-nums text-muted-foreground">
                {planPriceLabel} {passCycleSuffix}
              </span>
            </div>

            <p className="mt-1.5 max-w-xl text-sm leading-relaxed text-muted-foreground">
              {isPaidPlan
                ? `Includes ${formatUsdCents(grantCents)} in model credit for this pass. One-time payment — renew anytime.`
                : `Includes ${formatUsdCents(grantCents || 50)} in starter credit. Upgrade for full model access and cloud VM hours.`}
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2.5">
            <Button asChild size="sm" variant="outline" className="rounded-lg">
              <Link href="/pricing">
                View plans
                <ExternalLink className="ml-1.5 size-3.5" strokeWidth={1.5} />
              </Link>
            </Button>

            {isPaidPlan ? (
              <Button
                type="button"
                size="sm"
                disabled={isOpeningPortal}
                onClick={() => void handleOpenPortal()}
                className="cursor-pointer rounded-lg"
              >
                {isOpeningPortal ? (
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                ) : null}
                {isOpeningPortal ? "Opening portal..." : "Manage subscription"}
              </Button>
            ) : (
              <Button asChild size="sm" className="rounded-lg">
                <Link href="/pricing">Upgrade</Link>
              </Button>
            )}
          </div>
        </div>
      </section>

      {/* Workspace Compute Section */}
      {billing.sandboxUsage ? (
        <section className="rounded-xl border border-border bg-card p-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold text-foreground">
                  Cloud workspaces
                </h2>
                <span
                  className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium ${
                    billing.sandboxUsage.billingMode === "blocked"
                      ? "border-destructive/30 bg-destructive/10 text-destructive"
                      : "border-border bg-muted/50 text-foreground"
                  }`}
                >
                  {billing.sandboxUsage.billingMode === "included"
                    ? "Included hours"
                    : billing.sandboxUsage.billingMode === "overflow"
                      ? "Using credit balance"
                      : "VM limit reached"}
                </span>
              </div>
              <p className="max-w-xl text-sm leading-relaxed text-muted-foreground">
                {isPaidPlan
                  ? `Includes ${billing.sandboxUsage.includedHours} vCPU-hrs per cycle. Additional VM hours draw from your credit balance (${formatUsdCents(billing.sandboxUsage.standardOverflowCentsPerHour)}/hr${billing.heavyVmAllowed ? ` · ${formatUsdCents(billing.sandboxUsage.heavyOverflowCentsPerHour)}/hr on 2x8 · ${formatUsdCents(billing.sandboxUsage.ultraOverflowCentsPerHour ?? 48)}/hr on 4x16` : ""}).`
                  : `Includes ${billing.sandboxUsage.includedHours} vCPU-hrs (1 vCPU · 4 GB · 100 GB). Upgrade to Sprint ($1.50/wk) for 6 vCPU-hrs included and balance-backed extra hours.`}
              </p>
            </div>
            <div className="shrink-0 text-left sm:text-right tabular-nums">
              <div className="text-sm font-semibold text-foreground">
                {billing.sandboxUsage.usedHours.toFixed(1)}h /{" "}
                {billing.sandboxUsage.includedHours} vCPU-hrs included
              </div>
              <div className="text-xs text-muted-foreground">
                Up to {billing.maxConcurrentVms ?? 1} concurrent{" "}
                {(billing.maxConcurrentVms ?? 1) === 1 ? "VM" : "VMs"}
                {billing.heavyVmAllowed
                  ? ` (${billing.maxConcurrentVcpus ?? 8} active vCPUs · 1 / 2 / 4 vCPU)`
                  : ""}
              </div>
            </div>
          </div>

          <div className="mt-4 space-y-2.5">
            <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
              <div
                className={`h-full rounded-full transition-[width] duration-200 ${
                  billing.sandboxUsage.billingMode === "blocked"
                    ? "bg-destructive"
                    : "bg-foreground"
                }`}
                style={{
                  width: `${Math.min(
                    100,
                    billing.sandboxUsage.includedHours > 0
                      ? Math.round(
                          (billing.sandboxUsage.usedHours /
                            billing.sandboxUsage.includedHours) *
                            100,
                        )
                      : 100,
                  )}%`,
                }}
              />
            </div>

            {billing.sandboxUsage.runway ? (
              <div
                className={`grid grid-cols-1 gap-2 pt-1 text-xs tabular-nums ${
                  billing.heavyVmAllowed ? "sm:grid-cols-3" : "sm:grid-cols-2"
                }`}
              >
                {billing.heavyVmAllowed ? (
                  <>
                    <div className="rounded-lg border border-border/70 bg-muted/25 px-3 py-2.5">
                      <div className="text-muted-foreground">
                        1 vCPU · 4 GB (1×)
                      </div>
                      <div className="mt-0.5 font-medium text-foreground">
                        {billing.sandboxUsage.runway.inOverflow
                          ? `${billing.sandboxUsage.runway.bySize["1x4"].overflowLabel} balance runway`
                          : `${billing.sandboxUsage.runway.bySize["1x4"].includedLabel} included left`}
                      </div>
                    </div>
                    <div className="rounded-lg border border-border/70 bg-muted/25 px-3 py-2.5">
                      <div className="text-muted-foreground">
                        2 vCPU · 8 GB (2×)
                      </div>
                      <div className="mt-0.5 font-medium text-foreground">
                        {billing.sandboxUsage.runway.inOverflow
                          ? `${billing.sandboxUsage.runway.bySize["2x8"].overflowLabel} balance runway`
                          : `${billing.sandboxUsage.runway.bySize["2x8"].includedLabel} included left`}
                      </div>
                    </div>
                    <div className="rounded-lg border border-border/70 bg-muted/25 px-3 py-2.5">
                      <div className="text-muted-foreground">
                        4 vCPU · 16 GB (4×)
                      </div>
                      <div className="mt-0.5 font-medium text-foreground">
                        {billing.sandboxUsage.runway.inOverflow
                          ? `${billing.sandboxUsage.runway.bySize["4x16"].overflowLabel} balance runway`
                          : `${billing.sandboxUsage.runway.bySize["4x16"].includedLabel} included left`}
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="rounded-lg border border-border/70 bg-muted/25 px-3 py-2.5">
                      <div className="text-muted-foreground">
                        {billing.sandboxUsage.runway.inOverflow
                          ? "Overflow this cycle"
                          : "Included remaining"}
                      </div>
                      <div className="mt-0.5 font-medium text-foreground">
                        {billing.sandboxUsage.runway.inOverflow
                          ? `${Math.max(0, billing.sandboxUsage.usedHours - billing.sandboxUsage.includedHours).toFixed(1)}h (${billing.isAdmin ? "Admin exempt · $0.00" : `$${(billing.sandboxUsage.overflowCentsThisCycle / 100).toFixed(2)} from balance`})`
                          : `${billing.sandboxUsage.runway.bySize["1x4"].includedLabel} left at 1 vCPU · 4 GB`}
                      </div>
                    </div>
                    <div className="rounded-lg border border-border/70 bg-muted/25 px-3 py-2.5">
                      <div className="text-muted-foreground">
                        {billing.isAdmin
                          ? "Balance runway"
                          : "Balance runway (1 vCPU · $0.12/hr)"}
                      </div>
                      <div className="mt-0.5 font-medium text-foreground">
                        {billing.isAdmin
                          ? "Unlimited (Admin)"
                          : billing.plan !== "free"
                            ? `${billing.sandboxUsage.runway.bySize["1x4"].overflowLabel} available`
                            : "Upgrade to Sprint for balance overflow"}
                      </div>
                    </div>
                  </>
                )}
              </div>
            ) : null}

            {billing.heavyVmAllowed ? (
              <label
                htmlFor="auto-step-down-overflow"
                aria-label="Auto-step down to 1 vCPU before overflow"
                className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs"
              >
                <div>
                  <div className="font-medium text-foreground">
                    Auto-step down to 1 vCPU before overflow
                  </div>
                  <div className="text-muted-foreground">
                    Automatically drops 2x8 and 4x16 workspaces back to 1x4
                    ($0.12/hr) when included vCPU-hours run out.
                  </div>
                </div>
                <input
                  id="auto-step-down-overflow"
                  type="checkbox"
                  defaultChecked={billing.autoStepDownOnOverflow ?? true}
                  onChange={async (e) => {
                    const checked = e.target.checked;
                    const res = await fetch("/api/billing/me", {
                      method: "PATCH",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ autoStepDownOnOverflow: checked }),
                    });
                    if (res.ok) {
                      toast.success(
                        checked
                          ? "Auto-step down enabled before paid overflow"
                          : "Auto-step down disabled",
                      );
                    } else {
                      toast.error("Could not update preference");
                    }
                  }}
                  className="size-4 shrink-0 rounded border-border"
                />
              </label>
            ) : null}

            {billing.sandboxUsage.overflowCentsThisCycle > 0 ? (
              <p className="text-xs text-muted-foreground tabular-nums">
                Overflow compute billed from balance this cycle:{" "}
                <span className="font-medium text-foreground">
                  {formatUsdCents(billing.sandboxUsage.overflowCentsThisCycle)}
                </span>
              </p>
            ) : null}
          </div>
        </section>
      ) : null}

      {/* Credit Balance Section */}
      <section className="rounded-xl border border-border bg-card p-5">
        <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
          <div>
            <h2 className="text-base font-semibold text-foreground">
              Credit balance
            </h2>
            <p className="mt-1.5 max-w-xl text-sm leading-relaxed text-muted-foreground">
              {hasFutureRenewal ? (
                <>
                  Your current pass expires in{" "}
                  <span className="font-semibold text-foreground tabular-nums">
                    {renewalDays} {renewalDays === 1 ? "day" : "days"}
                  </span>
                  .{" "}
                </>
              ) : null}
              {isPaidPlan
                ? `Includes ${formatUsdCents(grantCents)} in model credit for this pass. Unused pass credit expires at the end of the pass.`
                : `Includes ${formatUsdCents(grantCents || 50)} in starter credit.`}
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {isPaidPlan ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setShowTopupPicker((prev) => !prev)}
                className="cursor-pointer rounded-lg"
              >
                <Plus className="mr-1.5 size-3.5" strokeWidth={1.5} />
                Add credit
              </Button>
            ) : (
              <Button
                asChild
                size="sm"
                variant="outline"
                className="rounded-lg"
              >
                <Link href="/pricing">Upgrade</Link>
              </Button>
            )}
          </div>
        </div>

        {showTopupPicker ? (
          <div className="mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-muted/30 p-3">
            <span className="mr-1 text-xs font-medium text-muted-foreground">
              Select top-up amount
            </span>
            {[500, 1000, 2500, 5000].map((amount) => {
              const ngnApprox =
                Math.round(((amount / 100) * 1328.78) / 100) * 100;
              return (
                <Button
                  key={amount}
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={isCheckingOut !== null}
                  onClick={() => void handleTopup(amount)}
                  className="h-7 cursor-pointer rounded-md bg-background px-2.5 font-mono text-xs font-medium tabular-nums"
                >
                  {isCheckingOut === amount ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : isNgn ? (
                    `+$${amount / 100} (₦${ngnApprox.toLocaleString("en-NG")})`
                  ) : (
                    `+$${amount / 100}`
                  )}
                </Button>
              );
            })}
          </div>
        ) : null}

        {/* Entry Obsidian Cloud Credit Card + Breakdown Rows (side-by-side on desktop) */}
        <div className="mt-6 grid grid-cols-1 gap-6 md:grid-cols-[260px_1fr] md:items-center">
          <div className="relative flex aspect-[1.62/1] w-full max-w-[304px] md:max-w-[260px] flex-col justify-between overflow-hidden rounded-2xl border border-white/10 bg-neutral-950 p-5 text-white shadow-sm">
            {/* Subtle diagonal card sheen */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 bg-[linear-gradient(125deg,rgba(255,255,255,0.07)_0%,rgba(255,255,255,0.015)_42%,transparent_43%,transparent_100%)]"
            />
            {/* Delicate layered cloud silhouettes */}
            <svg
              aria-hidden="true"
              viewBox="0 0 304 188"
              fill="none"
              className="pointer-events-none absolute inset-0 h-full w-full"
            >
              <path
                d="M174 146h92c13.255 0 24-10.297 24-23 0-11.88-9.39-21.656-21.45-22.878C264.86 84.56 250.56 73 233.5 73c-15.49 0-28.69 9.52-33.86 22.92C196.45 94.68 192.86 94 189 94c-14.912 0-27 11.64-27 26 0 14.36 12.088 26 27 26h-15Z"
                fill="white"
                fillOpacity="0.045"
              />
              <path
                d="M204 170h78c10.493 0 19-8.059 19-18s-8.507-18-19-18c-.94 0-1.86.065-2.76.19C275.34 123.59 264.93 116 252.6 116c-11.65 0-21.66 6.76-26.07 16.43-2.31-.92-4.85-1.43-7.53-1.43-11.046 0-20 8.507-20 19 0 10.493 8.954 20 20 20h-15Z"
                fill="white"
                fillOpacity="0.06"
              />
              <path
                d="M-12 162h54c7.732 0 14-5.82 14-13 0-6.77-5.6-12.33-12.78-12.94C40.91 128.43 33.42 123 24.5 123c-8.28 0-15.39 4.7-18.54 11.42C4.29 133.82 2.45 133.5 0.5 133.5c-8.008 0-14.5 6.044-14.5 13.5 0 7.456 6.492 15 14.5 15H-12Z"
                fill="white"
                fillOpacity="0.035"
              />
            </svg>

            <div className="relative flex items-start justify-between gap-3">
              <span className="font-mono text-[11px] tracking-wide text-white/65">
                entry {billing.planName.toLowerCase()}
              </span>
              {/* Metallic Entry Cloud chip emblem */}
              <span className="flex h-7 w-9 items-center justify-center rounded-md border border-white/25 bg-white/12 shadow-inner">
                <EntryMark className="size-4 text-white" />
              </span>
            </div>

            <div className="relative">
              <p className="font-mono text-2xl font-semibold tracking-tight tabular-nums text-white sm:text-[26px]">
                {formatUsdCents(totalAvailableCents)}
              </p>
              <p className="mt-1.5 truncate text-xs text-white/75">
                {username}
              </p>
            </div>
          </div>

          {/* Separated Credit Breakdown Rows */}
          <div className="space-y-1 text-sm">
            {isPaidPlan ? (
              <div className="flex items-center justify-between rounded-lg px-3 py-2">
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  Monthly plan credit
                  <Info
                    className="size-3.5 text-muted-foreground/70"
                    strokeWidth={1.5}
                  />
                </span>
                <span className="font-mono text-sm tabular-nums text-foreground">
                  {planCreditCents > grantCents
                    ? formatUsdCents(planCreditCents)
                    : `${formatUsdCents(planCreditCents)} / ${formatUsdCents(grantCents)}`}
                </span>
              </div>
            ) : null}

            <div className="flex items-center justify-between rounded-lg bg-muted/25 px-3 py-2">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                Free credit
                <Info
                  className="size-3.5 text-muted-foreground/70"
                  strokeWidth={1.5}
                />
              </span>
              <span className="font-mono text-sm tabular-nums text-foreground">
                {formatUsdCents(freeCreditCents)}
              </span>
            </div>

            {giftedCreditCents > 0 ? (
              <div className="flex items-center justify-between rounded-lg bg-muted/25 px-3 py-2">
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  Gifted credit
                  <Info
                    className="size-3.5 text-muted-foreground/70"
                    strokeWidth={1.5}
                  />
                </span>
                <span className="font-mono text-sm tabular-nums text-foreground">
                  {formatUsdCents(giftedCreditCents)}
                </span>
              </div>
            ) : null}

            <div className="flex items-center justify-between rounded-lg bg-muted/40 px-3 py-2">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                Purchased credit
                <Info
                  className="size-3.5 text-muted-foreground/70"
                  strokeWidth={1.5}
                />
              </span>
              <span className="font-mono text-sm tabular-nums text-foreground">
                {formatUsdCents(topUpBalanceCents)}
              </span>
            </div>

            <div className="flex items-center justify-between rounded-lg bg-muted/70 px-3 py-2 font-medium">
              <span className="text-foreground">Total available credit</span>
              <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                {formatUsdCents(totalAvailableCents)}
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* Credit Expiration Schedule Section */}
      <section className="rounded-xl border border-border bg-card p-5 sm:p-6 md:p-5">
        <h2 className="text-base font-semibold text-foreground">
          Credit expiration schedule
        </h2>

        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-border/60 text-xs text-muted-foreground">
                <th className="pb-2.5 font-medium">Type</th>
                <th className="pb-2.5 font-medium">Credit balance</th>
                <th className="pb-2.5 text-right font-medium">Expiration</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              {isPaidPlan ? (
                <tr>
                  <td className="py-3 md:py-2 font-medium text-foreground">
                    Monthly plan
                  </td>
                  <td className="py-3 md:py-2 font-mono text-xs tabular-nums text-muted-foreground sm:text-sm">
                    {planCreditCents > grantCents
                      ? formatUsdCents(planCreditCents)
                      : `${formatUsdCents(planCreditCents)} / ${formatUsdCents(grantCents)}`}
                  </td>
                  <td className="py-3 md:py-2 text-right font-mono text-xs tabular-nums text-muted-foreground sm:text-sm">
                    {hasFutureRenewal && billing.expiresAt
                      ? formatExpirationDate(billing.expiresAt)
                      : "No expiration"}
                  </td>
                </tr>
              ) : null}
              {!isPaidPlan || freeCreditCents > 0 ? (
                <tr>
                  <td className="py-3 md:py-2 font-medium text-foreground">
                    Free
                  </td>
                  <td className="py-3 md:py-2 font-mono text-xs tabular-nums text-muted-foreground sm:text-sm">
                    {formatUsdCents(freeCreditCents)}
                  </td>
                  <td className="py-3 md:py-2 text-right font-mono text-xs tabular-nums text-muted-foreground sm:text-sm">
                    {billing.freeExpiresAt
                      ? formatExpirationDate(billing.freeExpiresAt)
                      : "30 days"}
                  </td>
                </tr>
              ) : null}
              {giftedCreditCents > 0 ? (
                <tr>
                  <td className="py-3 md:py-2 font-medium text-foreground">
                    Gifted
                  </td>
                  <td className="py-3 md:py-2 font-mono text-xs tabular-nums text-muted-foreground sm:text-sm">
                    {formatUsdCents(giftedCreditCents)}
                  </td>
                  <td className="py-3 md:py-2 text-right font-mono text-xs tabular-nums text-muted-foreground sm:text-sm">
                    {billing.giftedExpiresAt
                      ? formatExpirationDate(billing.giftedExpiresAt)
                      : "90 days"}
                  </td>
                </tr>
              ) : null}
              {topUpBalanceCents > 0 ? (
                <tr>
                  <td className="py-3 md:py-2 font-medium text-foreground">
                    Purchased
                  </td>
                  <td className="py-3 md:py-2 font-mono text-xs tabular-nums text-muted-foreground sm:text-sm">
                    {formatUsdCents(topUpBalanceCents)}
                  </td>
                  <td className="py-3 md:py-2 text-right font-mono text-xs tabular-nums text-muted-foreground sm:text-sm">
                    Never expires
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
