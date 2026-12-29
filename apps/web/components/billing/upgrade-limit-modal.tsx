"use client";

import { ArrowRight, Check, CreditCard } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useSWRConfig } from "swr";
import { useSession } from "@/hooks/use-session";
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

/** Never interpret an unchecked or previous-account currency as a USD quote. */
export function resolveUpgradeQuoteCurrency(
  receipt: { userId?: string; detectedCurrency?: unknown } | undefined,
  userId: string | undefined,
  failed: boolean,
): "USD" | "NGN" | null {
  if (failed || !userId || receipt?.userId !== userId) return null;
  const currency = receipt.detectedCurrency;
  return currency === "NGN" || currency === "USD" ? currency : null;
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
  "flex min-h-11 w-full items-center justify-between gap-2 rounded-lg bg-foreground px-3 py-2 text-left text-sm font-medium text-background transition-opacity hover:opacity-85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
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
  const {
    data: billingMe,
    error: billingError,
    isLoading: billingLoading,
    isValidating: billingValidating,
    mutate: refreshBilling,
  } = useBillingMe();
  const {
    session,
    loading: sessionLoading,
    validating: sessionValidating,
    error: sessionError,
  } = useSession();
  const { mutate } = useSWRConfig();
  const accountId = session?.user?.id;
  const currency = resolveUpgradeQuoteCurrency(
    billingMe,
    accountId,
    Boolean(
      billingError || sessionError || sessionLoading || sessionValidating,
    ),
  );
  const checkedMismatch = useRef<{
    accountId: string;
    receiptId?: string;
  } | null>(null);
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    if (!open || !accountId || !billingMe || billingMe.userId === accountId) {
      checkedMismatch.current = null;
      return;
    }
    if (
      billingValidating ||
      (checkedMismatch.current?.accountId === accountId &&
        checkedMismatch.current.receiptId === billingMe.userId)
    )
      return;
    checkedMismatch.current = { accountId, receiptId: billingMe.userId };
    void refreshBilling().catch(() => {});
  }, [open, accountId, billingMe, billingValidating, refreshBilling]);
  const checkingQuote =
    !currency &&
    (billingLoading ||
      billingValidating ||
      sessionLoading ||
      sessionValidating ||
      retrying);
  const retryQuote = async () => {
    setRetrying(true);
    try {
      await Promise.allSettled([mutate("/api/auth/info"), refreshBilling()]);
    } finally {
      setRetrying(false);
    }
  };
  const offer = getUpgradeOffer(reason);
  const [cadence, setCadence] = useState<"weekly" | "monthly">("weekly");
  const plan = offer[cadence];
  const paidBalance =
    errorCode === "PLAN_BALANCE_EXHAUSTED" && reason !== "free_daily_limit";
  const heavy = reason === "scale_heavy_vm";
  const daily = errorCode === "FREE_DAILY_LIMIT_REACHED";
  const windowLimit = errorCode === "PLAN_WINDOW_LIMIT_REACHED";
  const title = heavy
    ? "Larger workspace required"
    : paidBalance
      ? "Model credit exhausted"
      : daily
        ? "Daily usage limit reached"
        : windowLimit
          ? "Usage window reached"
          : errorCode === "MODEL_PLAN_REQUIRED"
            ? "Choose a plan for this model"
            : errorCode === "SANDBOX_CAP_REACHED"
              ? "Workspace allowance used"
              : errorCode === "SANDBOX_CONCURRENCY_LIMIT_REACHED"
                ? "Workspace concurrency limit reached"
                : "Your plan limit has been reached";
  const showTopup = reason !== "free_daily_limit" && !heavy;
  const showPlan = offer.hasHigherTier && !paidBalance;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden rounded-xl p-0 sm:max-w-[420px] [&>[data-slot=dialog-close]]:flex [&>[data-slot=dialog-close]]:size-11 [&>[data-slot=dialog-close]]:items-center [&>[data-slot=dialog-close]]:justify-center">
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-5 pb-3 sm:px-5">
          <DialogTitle className="pr-10 text-lg leading-tight font-semibold tracking-tight">
            {title}
          </DialogTitle>
          <DialogDescription className="mt-1.5 break-words text-sm leading-snug">
            {detailMessage ||
              (heavy
                ? "Scale includes larger Linux workspaces."
                : paidBalance
                  ? "Add Extra Credits to keep working."
                  : windowLimit && showTopup
                    ? "Wait for your usage window to reset, or use purchased Extra Credits to bypass plan pacing limits."
                    : showPlan
                      ? "Choose a one-time pass with included model credit and workspaces."
                      : "See the options below.")}
          </DialogDescription>

          {showPlan && (
            <div className="mt-3 overflow-hidden rounded-xl border border-border">
              <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/40 px-3 pt-2.5 pb-2">
                <p className="text-sm font-semibold">{plan.name} pass</p>
                <div
                  className="flex shrink-0 rounded-lg border border-border bg-background p-0.5"
                  role="group"
                  aria-label="Pass duration"
                >
                  {(["weekly", "monthly"] as const).map((value) => (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={cadence === value}
                      onClick={() => setCadence(value)}
                      className={`min-h-9 rounded-md px-2.5 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${cadence === value ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground"}`}
                    >
                      {value === "weekly" ? "7 days" : "1 month"}
                    </button>
                  ))}
                </div>
              </div>
              <div className="bg-muted/40 px-3 pb-2.5">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  <p className="text-2xl leading-none font-semibold tracking-tight tabular-nums">
                    {currency ? (
                      formatUpgradePrice(plan.id, currency)
                    ) : (
                      <span
                        className="text-sm font-medium text-muted-foreground"
                        role="status"
                      >
                        {checkingQuote
                          ? "Checking price…"
                          : "Price unavailable"}
                      </span>
                    )}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {formatUsdCents(plan.creditGrantCents)} USD model credit
                    included
                  </p>
                </div>
                <p className="mt-2 text-xs leading-snug text-muted-foreground">
                  {cadence === "weekly" ? "7 days" : "One UTC calendar month"}{" "}
                  from confirmed payment. No automatic renewal. A new pass
                  replaces your previous period and unused pass credit;
                  purchased Extra Credits are kept.
                </p>
              </div>
              <div className="space-y-1.5 px-3 py-2.5 text-sm">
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
              </div>
            </div>
          )}

          {windowLimit && showTopup && detailMessage && (
            <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
              Wait for your usage window to reset, or use purchased Extra
              Credits to bypass plan pacing limits.
            </p>
          )}
        </div>

        <div className="shrink-0 border-t border-border bg-background px-4 pt-2.5 pb-2 sm:px-5">
          {showPlan && currency && (
            <Action
              href={`/pricing?subscribe=${plan.id}`}
              onClick={onSelectPlan ? () => onSelectPlan(plan.id) : undefined}
              className={primary}
            >
              <span>
                Choose {plan.name} ·{" "}
                {cadence === "weekly" ? "7 days" : "1 month"}
              </span>
              <span className="flex shrink-0 items-center gap-2 font-semibold tabular-nums">
                {formatUpgradePrice(plan.id, currency)}
                <ArrowRight aria-hidden="true" className="size-4 shrink-0" />
              </span>
            </Action>
          )}
          {showPlan && !currency && checkingQuote && (
            <button
              type="button"
              disabled
              className={`${primary} justify-center opacity-60`}
            >
              Checking price…
            </button>
          )}
          {showPlan && !currency && !checkingQuote && (
            <button
              type="button"
              onClick={() => void retryQuote()}
              className={`${secondary} w-full`}
            >
              Retry
            </button>
          )}
          {showTopup && (
            <div className={showPlan ? "mt-2" : undefined}>
              <Action
                href="/settings/billing?topup=500"
                onClick={
                  onBuyExtraCredits ? () => onBuyExtraCredits(500) : undefined
                }
                className={!showPlan ? primary : `${secondary} w-full gap-2`}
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

          <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
            <Link
              href="/pricing"
              className="inline-flex min-h-9 items-center font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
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
                  className="min-h-9 font-medium underline underline-offset-4"
                >
                  Use free model
                </button>
              )}
            <button
              type="button"
              onClick={onClose}
              className="min-h-9 font-medium text-muted-foreground hover:text-foreground"
            >
              Not now
            </button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
