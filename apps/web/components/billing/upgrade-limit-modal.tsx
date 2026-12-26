"use client";

import { ArrowRight, Check, Cpu, CreditCard, Layers } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { useBillingMe } from "@/components/sidebar-billing-widget";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  PLAN_CATALOG,
  resolvePlanNairaPrice,
  type PlanId,
} from "@/lib/billing/plans";
import { formatUsdCents } from "@/lib/format-usd";

export type UpgradeLimitReason =
  | "free_daily_limit"
  | "sprint_weekly_or_vm_limit"
  | "builder_limit"
  | "scale_limit"
  | "scale_heavy_vm";

export type StructuredLimitErrorCode =
  | "MODEL_PLAN_REQUIRED"
  | "FREE_DAILY_LIMIT_REACHED"
  | "PLAN_WINDOW_LIMIT_REACHED"
  | "PLAN_BALANCE_EXHAUSTED"
  | "SANDBOX_CAP_REACHED"
  | "SANDBOX_CONCURRENCY_LIMIT_REACHED"
  | "SCALE_REQUIRED_FOR_HEAVY_VM";

interface UpgradeLimitModalProps {
  open: boolean;
  reason: UpgradeLimitReason;
  detailMessage?: string | null;
  errorCode?: StructuredLimitErrorCode | null;
  onClose: () => void;
  onSelectPlan?: (planId: string) => void;
  onBuyExtraCredits?: (amountCents: number) => void;
  onSwitchToFreeModel?: () => void;
}

export function getUpgradeOffer(reason: UpgradeLimitReason) {
  const tier =
    reason === "free_daily_limit"
      ? "sprint"
      : reason === "sprint_weekly_or_vm_limit"
        ? "builder"
        : "scale";
  return {
    weekly: PLAN_CATALOG[`${tier}_weekly` as PlanId],
    monthly: PLAN_CATALOG[`${tier}_monthly` as PlanId],
    hasHigherTier: reason !== "scale_limit",
  };
}

export function formatUpgradePrice(planId: PlanId, currency: "USD" | "NGN") {
  const plan = PLAN_CATALOG[planId];
  return currency === "NGN"
    ? `₦${resolvePlanNairaPrice(plan.id, plan.priceUsdCents).toLocaleString("en-NG")}`
    : formatUsdCents(plan.priceUsdCents);
}

function Action({
  href,
  onClick,
  className,
  children,
}: {
  href: string;
  onClick?: () => void;
  className: string;
  children: React.ReactNode;
}) {
  return onClick ? (
    <button type="button" onClick={onClick} className={className}>
      {children}
    </button>
  ) : (
    <Link href={href} className={className}>
      {children}
    </Link>
  );
}

const primary =
  "flex min-h-11 w-full items-center justify-between gap-2 rounded-lg bg-foreground px-4 py-2.5 text-left text-sm font-medium text-background transition-opacity hover:opacity-85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
const secondary =
  "inline-flex min-h-10 items-center justify-center rounded-lg border border-border px-3 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

export function UpgradeLimitModal({
  open,
  reason,
  detailMessage,
  errorCode,
  onClose,
  onSelectPlan,
  onBuyExtraCredits,
  onSwitchToFreeModel,
}: UpgradeLimitModalProps) {
  const { data: billingMe } = useBillingMe();
  const currency = billingMe?.detectedCurrency === "NGN" ? "NGN" : "USD";
  const offer = getUpgradeOffer(reason);
  const [cadence, setCadence] = useState<"weekly" | "monthly">("weekly");
  const plan = offer[cadence];
  const paidBalance =
    errorCode === "PLAN_BALANCE_EXHAUSTED" && reason !== "free_daily_limit";
  const heavy = reason === "scale_heavy_vm";
  const daily = errorCode === "FREE_DAILY_LIMIT_REACHED";
  const windowLimit = errorCode === "PLAN_WINDOW_LIMIT_REACHED";
  const title = heavy
    ? "More power for demanding builds"
    : paidBalance
      ? "Refill your model balance"
      : daily
        ? "Keep building beyond today"
        : windowLimit
          ? "More room for your next run"
          : "Make room for bigger work";
  const showTopup = reason !== "free_daily_limit" && !heavy;
  const showPlan = offer.hasHigherTier && !paidBalance;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="max-h-[calc(100dvh-2rem)] gap-0 overflow-y-auto rounded-xl p-0 sm:max-w-[480px]">
        <div className="px-5 pt-6 pb-4 sm:px-7">
          <div className="mb-4 flex size-10 items-center justify-center rounded-xl border border-border bg-muted/60">
            {heavy ? <Cpu className="size-5" /> : <Layers className="size-5" />}
          </div>
          <DialogTitle className="pr-5 text-[25px] leading-tight font-semibold tracking-tight">
            {title}
          </DialogTitle>
          <DialogDescription className="mt-2 text-sm leading-relaxed">
            {detailMessage ||
              (heavy
                ? "Scale includes larger Linux workspaces for your demanding tasks."
                : "Choose a one-time pass with model credit and included cloud workspaces. No automatic renewal.")}
          </DialogDescription>
        </div>

        {showPlan && (
          <div className="mx-5 overflow-hidden rounded-xl border border-border sm:mx-7">
            <div className="flex items-center justify-between gap-3 bg-muted/40 px-4 pt-4 pb-3">
              <div>
                <p className="text-sm font-semibold">{plan.name} pass</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Pay once. Build in the cloud.
                </p>
              </div>
              <div
                className="flex rounded-lg border border-border bg-background p-0.5"
                role="group"
                aria-label="Pass duration"
              >
                {(["weekly", "monthly"] as const).map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={cadence === value}
                    onClick={() => setCadence(value)}
                    className={`min-h-8 rounded-md px-2.5 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${cadence === value ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground"}`}
                  >
                    {value === "weekly" ? "7 days" : "30 days"}
                  </button>
                ))}
              </div>
            </div>
            <div className="bg-muted/40 px-4 pb-4">
              <p className="text-4xl leading-none font-semibold tracking-tight tabular-nums">
                {formatUpgradePrice(plan.id, currency)}
              </p>
              <p className="mt-2 text-xs text-muted-foreground">
                {formatUsdCents(plan.creditGrantCents)} USD model credit
                included
              </p>
            </div>
            <div className="space-y-2.5 px-4 py-4 text-sm">
              {[
                `${plan.sandboxHoursCap} included vCPU-hours · ${plan.maxConcurrentVms} concurrent workspace${plan.maxConcurrentVms === 1 ? "" : "s"}`,
                `${plan.backgroundRunLabel} background runs`,
                `${plan.snapshotRetentionDays}-day workspace snapshot retention`,
                "Access to all available models",
                ...(plan.tier === "scale"
                  ? [
                      `1, 2 or 4 vCPU workspace sizes · up to ${plan.maxConcurrentVcpus} active vCPUs total`,
                    ]
                  : []),
              ].map((item) => (
                <div key={item} className="flex items-start gap-2.5">
                  <Check
                    aria-hidden="true"
                    className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                  />
                  <span>{item}</span>
                </div>
              ))}
              <Action
                href={`/pricing?subscribe=${plan.id}`}
                onClick={onSelectPlan ? () => onSelectPlan(plan.id) : undefined}
                className={`${primary} mt-3`}
              >
                <span>
                  Choose {plan.name} ·{" "}
                  {cadence === "weekly" ? "7 days" : "30 days"}
                </span>
                <ArrowRight aria-hidden="true" className="size-4 shrink-0" />
              </Action>
            </div>
          </div>
        )}

        {showTopup && (
          <div className="mx-5 mt-3 sm:mx-7">
            {windowLimit && (
              <p className="mb-2 text-xs leading-relaxed text-muted-foreground">
                Wait for your usage window to reset, or use purchased Extra
                Credits to bypass plan pacing limits.
              </p>
            )}
            <Action
              href="/settings/billing?topup=500"
              onClick={
                onBuyExtraCredits ? () => onBuyExtraCredits(500) : undefined
              }
              className={paidBalance ? primary : `${secondary} w-full gap-2`}
            >
              <CreditCard aria-hidden="true" className="size-4 shrink-0" />
              <span>
                {paidBalance
                  ? "Explore credit top-ups"
                  : "View extra credit options"}
              </span>
              {paidBalance && (
                <ArrowRight aria-hidden="true" className="size-4 shrink-0" />
              )}
            </Action>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-5 py-5 text-xs sm:px-7">
          <Link
            href="/pricing"
            className="font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            Compare all plans
          </Link>
          {onSwitchToFreeModel &&
            reason === "free_daily_limit" &&
            !daily &&
            errorCode !== "PLAN_BALANCE_EXHAUSTED" && (
              <button
                type="button"
                onClick={() => {
                  onSwitchToFreeModel();
                  onClose();
                }}
                className="font-medium underline underline-offset-4"
              >
                Use free model
              </button>
            )}
          <button
            type="button"
            onClick={onClose}
            className="font-medium text-muted-foreground hover:text-foreground"
          >
            Not now
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
