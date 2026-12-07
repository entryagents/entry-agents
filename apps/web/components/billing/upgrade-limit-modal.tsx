"use client";

import { ArrowRight, Coins, Server, ShieldAlert, X } from "lucide-react";
import Link from "next/link";

export type UpgradeLimitReason =
  | "free_daily_limit"
  | "sprint_weekly_or_vm_limit"
  | "builder_limit";

interface UpgradeLimitModalProps {
  open: boolean;
  reason: UpgradeLimitReason;
  detailMessage?: string | null;
  onClose: () => void;
  onSelectPlan?: (planId: string) => void;
  onBuyExtraCredits?: (amountCents: number) => void;
}

const MODAL_COPY: Record<
  UpgradeLimitReason,
  {
    title: string;
    subtitle: string;
    primaryPlanId: string;
    primaryLabel: string;
    primaryPrice: string;
    secondaryPlanId?: string;
    secondaryLabel?: string;
    showExtraCredits: boolean;
  }
> = {
  free_daily_limit: {
    title: "Daily prompt limit reached",
    subtitle:
      "Free includes 5 prompts per day. Upgrade to Sprint for unlimited prompts, higher Flash credit stretch, and 4-hour background runs.",
    primaryPlanId: "sprint_weekly",
    primaryLabel: "Upgrade to Sprint Weekly",
    primaryPrice: "$1.50 / 7d",
    secondaryPlanId: "sprint_monthly",
    secondaryLabel: "Sprint Monthly ($4 / 28d)",
    showExtraCredits: false,
  },
  sprint_weekly_or_vm_limit: {
    title: "Sprint limit reached",
    subtitle:
      "Upgrade to Builder for higher weekly pacing, higher Flash credit stretch, 16-hour background runs, and 14-day snapshots — or add $5 Extra Credits that never expire.",
    primaryPlanId: "builder_monthly",
    primaryLabel: "Upgrade to Builder Monthly",
    primaryPrice: "$10 / 28d",
    secondaryPlanId: "builder_weekly",
    secondaryLabel: "Builder Weekly ($3.50 / 7d)",
    showExtraCredits: true,
  },
  builder_limit: {
    title: "Builder limit reached",
    subtitle:
      "Upgrade to Scale for 2 concurrent VMs (2 vCPU / 4 GiB), no weekly lock, our highest Flash credit stretch, 24-hour background runs, and 30-day snapshots.",
    primaryPlanId: "scale_monthly",
    primaryLabel: "Upgrade to Scale Monthly",
    primaryPrice: "$25 / 28d",
    secondaryPlanId: "scale_weekly",
    secondaryLabel: "Scale Weekly ($8 / 7d)",
    showExtraCredits: true,
  },
};

export function UpgradeLimitModal({
  open,
  reason,
  detailMessage,
  onClose,
  onSelectPlan,
  onBuyExtraCredits,
}: UpgradeLimitModalProps) {
  if (!open) return null;

  const copy = MODAL_COPY[reason];
  const Icon = reason === "sprint_weekly_or_vm_limit" ? Server : ShieldAlert;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="upgrade-limit-modal-title"
    >
      <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 shadow-lg">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/50">
              <Icon className="h-4 w-4 text-foreground" />
            </div>
            <div>
              <h2
                id="upgrade-limit-modal-title"
                className="text-base font-medium text-foreground"
              >
                {copy.title}
              </h2>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
          {detailMessage || copy.subtitle}
        </p>

        <div className="mt-5 space-y-2.5">
          {onSelectPlan ? (
            <button
              type="button"
              onClick={() => onSelectPlan(copy.primaryPlanId)}
              className="flex h-10 w-full items-center justify-between rounded-lg bg-foreground px-4 text-sm font-medium text-background transition-opacity hover:opacity-90"
            >
              <span>{copy.primaryLabel}</span>
              <span className="inline-flex items-center gap-1.5 tabular-nums">
                {copy.primaryPrice}
                <ArrowRight className="h-3.5 w-3.5" />
              </span>
            </button>
          ) : (
            <Link
              href={`/pricing?subscribe=${encodeURIComponent(copy.primaryPlanId)}`}
              className="flex h-10 w-full items-center justify-between rounded-lg bg-foreground px-4 text-sm font-medium text-background transition-opacity hover:opacity-90"
            >
              <span>{copy.primaryLabel}</span>
              <span className="inline-flex items-center gap-1.5 tabular-nums">
                {copy.primaryPrice}
                <ArrowRight className="h-3.5 w-3.5" />
              </span>
            </Link>
          )}

          {copy.secondaryPlanId && copy.secondaryLabel && (
            <Link
              href={`/pricing?subscribe=${encodeURIComponent(copy.secondaryPlanId)}`}
              className="flex h-9 w-full items-center justify-center rounded-lg border border-border bg-background px-4 text-xs font-medium text-foreground transition-colors hover:bg-muted"
            >
              {copy.secondaryLabel}
            </Link>
          )}

          {copy.showExtraCredits && (
            <div className="pt-2">
              <div className="mb-2 text-center text-xs text-muted-foreground">
                Or continue immediately without changing plans
              </div>
              {onBuyExtraCredits ? (
                <button
                  type="button"
                  onClick={() => onBuyExtraCredits(500)}
                  className="flex h-9 w-full items-center justify-center gap-2 rounded-lg border border-border bg-muted/30 px-4 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                >
                  <Coins className="h-3.5 w-3.5 text-muted-foreground" />
                  <span>Add $5 Extra Credits (never expire)</span>
                </button>
              ) : (
                <Link
                  href="/settings/billing?topup=500"
                  className="flex h-9 w-full items-center justify-center gap-2 rounded-lg border border-border bg-muted/30 px-4 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                >
                  <Coins className="h-3.5 w-3.5 text-muted-foreground" />
                  <span>Add $5 Extra Credits (never expire)</span>
                </Link>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
