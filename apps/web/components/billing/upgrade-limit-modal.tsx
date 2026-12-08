"use client";

import {
  ArrowRight,
  Check,
  Clock,
  Coins,
  Cpu,
  Server,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";

export type UpgradeLimitReason =
  | "free_daily_limit"
  | "sprint_weekly_or_vm_limit"
  | "builder_limit"
  | "scale_heavy_vm";

export type StructuredLimitErrorCode =
  | "FREE_DAILY_LIMIT_REACHED"
  | "PLAN_WINDOW_LIMIT_REACHED"
  | "PLAN_BALANCE_EXHAUSTED"
  | "SANDBOX_CAP_REACHED"
  | "SCALE_REQUIRED_FOR_HEAVY_VM";

interface UpgradeLimitModalProps {
  open: boolean;
  reason: UpgradeLimitReason;
  detailMessage?: string | null;
  limitKind?: "prompts" | "sandbox" | "balance" | "heavy_vm";
  onClose: () => void;
  onSelectPlan?: (planId: string) => void;
  onBuyExtraCredits?: (amountCents: number) => void;
  onSwitchToFreeModel?: () => void;
}

function getTimeUntilUtcMidnight(): string {
  const now = new Date();
  const nextMidnight = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0,
    0,
    0,
  );
  const diffMs = Math.max(0, nextMidnight - now.getTime());
  const totalMins = Math.ceil(diffMs / 60_000);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  return `${hours}h ${mins}m`;
}

function ActionButton({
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
  if (onClick) {
    return (
      <button type="button" onClick={onClick} className={className}>
        {children}
      </button>
    );
  }
  return (
    <Link href={href} className={className}>
      {children}
    </Link>
  );
}

export function UpgradeLimitModal({
  open,
  reason,
  detailMessage,
  limitKind,
  onClose,
  onSelectPlan,
  onBuyExtraCredits,
  onSwitchToFreeModel,
}: UpgradeLimitModalProps) {
  const [resetCountdown, setResetCountdown] = useState(() =>
    getTimeUntilUtcMidnight(),
  );

  useEffect(() => {
    if (!open || reason !== "free_daily_limit") return;
    setResetCountdown(getTimeUntilUtcMidnight());
    const id = window.setInterval(() => {
      setResetCountdown(getTimeUntilUtcMidnight());
    }, 30_000);
    return () => window.clearInterval(id);
  }, [open, reason]);

  if (!open) return null;

  const isFreeModal = reason === "free_daily_limit";
  const isSprintModal = reason === "sprint_weekly_or_vm_limit";
  const isHeavyVmModal = reason === "scale_heavy_vm";

  const isSandboxCap =
    limitKind === "sandbox" ||
    Boolean(detailMessage && /sandbox/i.test(detailMessage));

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="upgrade-limit-modal-title"
    >
      <div className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-border bg-card p-5 shadow-xl sm:p-6">
        {/* Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            {isFreeModal ? (
              <div className="space-y-2">
                <div className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/[0.08] px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                  <Sparkles className="size-3 shrink-0" strokeWidth={1.75} />
                  <span>
                    You&apos;re on a roll · Workspace &amp; chat saved right
                    where you left off
                  </span>
                </div>
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px] text-muted-foreground tabular-nums">
                    <span>
                      {isSandboxCap
                        ? "Free sandbox allowance"
                        : "Daily prompts"}
                    </span>
                    <span className="font-mono text-foreground">
                      {isSandboxCap
                        ? "2 / 2 sandbox hrs"
                        : "5 / 5 daily prompts"}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/[0.08]">
                    <div className="h-full w-full rounded-full bg-emerald-500" />
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-2.5">
                <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/50">
                  {isHeavyVmModal ? (
                    <Cpu
                      className="size-4 text-foreground"
                      strokeWidth={1.75}
                    />
                  ) : isSprintModal ? (
                    <Server
                      className="size-4 text-foreground"
                      strokeWidth={1.75}
                    />
                  ) : (
                    <ShieldAlert
                      className="size-4 text-foreground"
                      strokeWidth={1.75}
                    />
                  )}
                </div>
                <span className="text-xs font-medium text-muted-foreground">
                  {isHeavyVmModal
                    ? "Scale compute"
                    : isSprintModal
                      ? "Upgrade to Builder"
                      : "Upgrade to Scale"}
                </span>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground cursor-pointer"
          >
            <X className="size-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* Free -> Sprint Weekly Conversion Modal */}
        {isFreeModal ? (
          <div className="mt-4">
            <h2
              id="upgrade-limit-modal-title"
              className="text-lg font-medium tracking-tight text-foreground sm:text-xl"
            >
              Don&apos;t lose your momentum — keep shipping for $1.50
            </h2>
            <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
              No monthly lock-in, no separate VM bill. Try a{" "}
              <span className="font-medium text-foreground">
                7-day Sprint for $1.50
              </span>{" "}
              (less than a coffee) — 100% goes straight into your wallet and
              stretches up to{" "}
              <span className="font-medium text-foreground">$2.70</span> on
              Flash models.
            </p>

            <ul className="mt-4 space-y-2 rounded-xl border border-border/70 bg-muted/25 p-3.5 text-xs text-muted-foreground">
              <li className="flex items-start gap-2">
                <Check
                  className="mt-0.5 size-3.5 shrink-0 text-emerald-500"
                  strokeWidth={2}
                />
                <span>
                  <strong className="font-medium text-foreground">
                    100% credit pass-through:
                  </strong>{" "}
                  $1.50 balance stretching up to $2.70 on DeepSeek V4.1 &amp;
                  GLM-5.3 Flash (1.8× deal) + Smart Auto-Route unlocked
                </span>
              </li>
              <li className="flex items-start gap-2">
                <Check
                  className="mt-0.5 size-3.5 shrink-0 text-emerald-500"
                  strokeWidth={2}
                />
                <span>
                  <strong className="font-medium text-foreground">
                    No separate sandbox bill:
                  </strong>{" "}
                  6h included Linux VM hours + instant virtual_bash + 3-day
                  snapshots &amp; 4h background runs
                </span>
              </li>
              <li className="flex items-start gap-2">
                <Check
                  className="mt-0.5 size-3.5 shrink-0 text-emerald-500"
                  strokeWidth={2}
                />
                <span>
                  <strong className="font-medium text-foreground">
                    All frontier models unlocked:
                  </strong>{" "}
                  Switch to Kimi K3, Step 5, Claude Haiku 5.5, or GPT-6 Luna
                  anytime
                </span>
              </li>
              <li className="flex items-start gap-2">
                <Check
                  className="mt-0.5 size-3.5 shrink-0 text-emerald-500"
                  strokeWidth={2}
                />
                <span>
                  <strong className="font-medium text-foreground">
                    Zero commitment:
                  </strong>{" "}
                  Try 7 days risk-free; cancel or pause anytime
                </span>
              </li>
            </ul>

            <div className="mt-4 space-y-2">
              <ActionButton
                href="/pricing?subscribe=sprint_weekly"
                onClick={
                  onSelectPlan ? () => onSelectPlan("sprint_weekly") : undefined
                }
                className="flex h-10 w-full items-center justify-between rounded-lg bg-emerald-600 px-4 text-sm font-medium text-white transition-colors hover:bg-emerald-500 cursor-pointer"
              >
                <span>Try Sprint Weekly — $1.50 / 7 days</span>
                <ArrowRight className="size-4 shrink-0" strokeWidth={1.75} />
              </ActionButton>

              <ActionButton
                href="/pricing?subscribe=sprint_monthly"
                onClick={
                  onSelectPlan
                    ? () => onSelectPlan("sprint_monthly")
                    : undefined
                }
                className="flex h-9 w-full items-center justify-center rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted cursor-pointer"
              >
                Or grab Sprint Monthly ($4 / 28 days) — save 33% &amp; get 2.0×
                Flash stretch
              </ActionButton>
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 tabular-nums">
                <Clock className="size-3.5 shrink-0" strokeWidth={1.5} />
                Free prompts reset in {resetCountdown}
              </span>
              <button
                type="button"
                onClick={() => {
                  onSwitchToFreeModel?.();
                  onClose();
                }}
                className="font-medium text-foreground underline decoration-border underline-offset-4 transition-colors hover:text-emerald-600 dark:hover:text-emerald-400 cursor-pointer"
              >
                Keep chatting on :free models ($0)
              </button>
            </div>
          </div>
        ) : isSprintModal ? (
          /* Sprint -> Builder Conversion Modal */
          <div className="mt-3">
            <h2
              id="upgrade-limit-modal-title"
              className="text-lg font-medium tracking-tight text-foreground"
            >
              You&apos;re shipping faster than a Sprint — unlock 3 concurrent
              VMs
            </h2>
            {detailMessage ? (
              <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                {detailMessage}
              </p>
            ) : null}

            <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div className="rounded-xl border border-border/70 bg-muted/20 p-3 text-xs">
                <div className="font-medium text-muted-foreground">
                  Current · Sprint
                </div>
                <ul className="mt-2 space-y-1.5 text-muted-foreground">
                  <li>1 concurrent Boxd VM</li>
                  <li>6h / 12h included sandbox</li>
                  <li>4h background runs</li>
                  <li>Up to 2.0× Flash stretch</li>
                </ul>
              </div>
              <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/[0.05] p-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">Builder</span>
                  <span className="font-mono text-[11px] text-emerald-700 tabular-nums dark:text-emerald-300">
                    $10 / 28d
                  </span>
                </div>
                <ul className="mt-2 space-y-1.5 text-foreground/90">
                  <li className="flex items-center gap-1.5">
                    <Check className="size-3 shrink-0 text-emerald-500" />
                    <span>$10 → up to $25 Flash (2.5×)</span>
                  </li>
                  <li className="flex items-center gap-1.5">
                    <Check className="size-3 shrink-0 text-emerald-500" />
                    <span>3 concurrent Boxd VMs</span>
                  </li>
                  <li className="flex items-center gap-1.5">
                    <Check className="size-3 shrink-0 text-emerald-500" />
                    <span>20h included + auto overflow</span>
                  </li>
                  <li className="flex items-center gap-1.5">
                    <Check className="size-3 shrink-0 text-emerald-500" />
                    <span>14-day snapshots · 16h runs</span>
                  </li>
                </ul>
              </div>
            </div>

            <div className="mt-4 space-y-2">
              <ActionButton
                href="/pricing?subscribe=builder_monthly"
                onClick={
                  onSelectPlan
                    ? () => onSelectPlan("builder_monthly")
                    : undefined
                }
                className="flex h-10 w-full items-center justify-between rounded-lg bg-emerald-600 px-4 text-sm font-medium text-white transition-colors hover:bg-emerald-500 cursor-pointer"
              >
                <span>Upgrade to Builder — $10 / 28 days</span>
                <ArrowRight className="size-4 shrink-0" strokeWidth={1.75} />
              </ActionButton>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <ActionButton
                  href="/pricing?subscribe=builder_weekly"
                  onClick={
                    onSelectPlan
                      ? () => onSelectPlan("builder_weekly")
                      : undefined
                  }
                  className="flex h-9 w-full items-center justify-center rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted cursor-pointer"
                >
                  Builder Weekly — $3.50 / 7d
                </ActionButton>
                <ActionButton
                  href="/settings/billing?topup=500"
                  onClick={
                    onBuyExtraCredits ? () => onBuyExtraCredits(500) : undefined
                  }
                  className="flex h-9 w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-muted/30 px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted cursor-pointer"
                >
                  <Coins className="size-3.5 text-muted-foreground" />
                  <span>Add $5 Extra Credits</span>
                </ActionButton>
              </div>
              <p className="text-center text-[11px] text-muted-foreground">
                Extra Credits never expire and bypass pacing windows
              </p>
            </div>
          </div>
        ) : (
          /* Builder -> Scale (or locked 2 vCPU Heavy VM toggle) Conversion Modal */
          <div className="mt-3">
            <h2
              id="upgrade-limit-modal-title"
              className="text-lg font-medium tracking-tight text-foreground"
            >
              {isHeavyVmModal
                ? "Unlock 2 vCPU / 4 GiB Heavy VMs on Scale"
                : "Build without watching the meter on Scale"}
            </h2>
            <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
              {detailMessage ||
                "Scale unlocks 6 concurrent VMs, opt-in 2 vCPU / 4 GiB Heavy VMs per project, 50h included sandbox hours, and no weekly pacing locks."}
            </p>

            <ul className="mt-4 space-y-2 rounded-xl border border-border/70 bg-muted/25 p-3.5 text-xs text-muted-foreground">
              <li className="flex items-start gap-2">
                <Check
                  className="mt-0.5 size-3.5 shrink-0 text-emerald-500"
                  strokeWidth={2}
                />
                <span>
                  <strong className="font-medium text-foreground">
                    $25 → up to $75 Flash usage (3.0×):
                  </strong>{" "}
                  highest model stretch + no weekly lock (35% 5h burst)
                </span>
              </li>
              <li className="flex items-start gap-2">
                <Check
                  className="mt-0.5 size-3.5 shrink-0 text-emerald-500"
                  strokeWidth={2}
                />
                <span>
                  <strong className="font-medium text-foreground">
                    6 concurrent VMs + opt-in 2 vCPU / 4 GiB Heavy VMs:
                  </strong>{" "}
                  toggle Heavy compute per project anytime
                </span>
              </li>
              <li className="flex items-start gap-2">
                <Check
                  className="mt-0.5 size-3.5 shrink-0 text-emerald-500"
                  strokeWidth={2}
                />
                <span>
                  <strong className="font-medium text-foreground">
                    50h included sandbox + seamless balance overflow:
                  </strong>{" "}
                  $0.12/hr standard · $0.24/hr heavy overflow
                </span>
              </li>
              <li className="flex items-start gap-2">
                <Check
                  className="mt-0.5 size-3.5 shrink-0 text-emerald-500"
                  strokeWidth={2}
                />
                <span>
                  <strong className="font-medium text-foreground">
                    24h background runs &amp; 30-day R2 snapshots
                  </strong>
                </span>
              </li>
            </ul>

            <div className="mt-4 space-y-2">
              <ActionButton
                href="/pricing?subscribe=scale_monthly"
                onClick={
                  onSelectPlan ? () => onSelectPlan("scale_monthly") : undefined
                }
                className="flex h-10 w-full items-center justify-between rounded-lg bg-emerald-600 px-4 text-sm font-medium text-white transition-colors hover:bg-emerald-500 cursor-pointer"
              >
                <span>Upgrade to Scale — $25 / 28 days</span>
                <ArrowRight className="size-4 shrink-0" strokeWidth={1.75} />
              </ActionButton>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <ActionButton
                  href="/pricing?subscribe=scale_weekly"
                  onClick={
                    onSelectPlan
                      ? () => onSelectPlan("scale_weekly")
                      : undefined
                  }
                  className="flex h-9 w-full items-center justify-center rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted cursor-pointer"
                >
                  Scale Weekly — $8 / 7d
                </ActionButton>
                <ActionButton
                  href="/settings/billing?topup=500"
                  onClick={
                    onBuyExtraCredits ? () => onBuyExtraCredits(500) : undefined
                  }
                  className="flex h-9 w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-muted/30 px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted cursor-pointer"
                >
                  <Coins className="size-3.5 text-muted-foreground" />
                  <span>Add $5 Extra Credits</span>
                </ActionButton>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
