import { getPlanDefinition, type PlanId } from "./plans";
import {
  BOXD_SIZE_SPECS,
  getSandboxPlanPolicy,
  type BoxdSizeId,
  type SandboxComputeTier,
} from "./sandbox-limits";

export const DEFAULT_STANDARD_OVERFLOW_CENTS_PER_HOUR = 12; // $0.12/hr (1x4: 1 vCPU / 4 GiB)
export const DEFAULT_HEAVY_OVERFLOW_CENTS_PER_HOUR = 24; // $0.24/hr (2x8: 2 vCPU / 8 GiB)
export const DEFAULT_ULTRA_OVERFLOW_CENTS_PER_HOUR = 48; // $0.48/hr (4x16: 4 vCPU / 16 GiB)

export const SANDBOX_POLICY_SETTINGS_ID = "sandbox-policy-config";

export interface SandboxPolicyConfig {
  updatedAt: string;
  /** Overflow compute rate in USD cents/hour for 1x4 (1 vCPU / 4 GiB) VMs. */
  standardOverflowCentsPerHour: number;
  /** Overflow compute rate in USD cents/hour for 2x8 (2 vCPU / 8 GiB) VMs. */
  heavyOverflowCentsPerHour: number;
  /** Overflow compute rate in USD cents/hour for 4x16 (4 vCPU / 16 GiB) VMs. */
  ultraOverflowCentsPerHour?: number;
  /** Included vCPU-hours per cycle by plan ID. */
  includedHoursByPlan: Partial<Record<PlanId, number>>;
  /** Optional admin overrides for max concurrent VMs & active vCPUs per plan tier. */
  maxConcurrentVmsByTier?: {
    free: number;
    sprint: number;
    builder: number;
    scale: number;
  };
  maxConcurrentVcpusByTier?: {
    free: number;
    sprint: number;
    builder: number;
    scale: number;
  };
  /** Tiered idle destroy thresholds (seconds) for multi-VM plans. */
  idleDestroySeconds: {
    free: number;
    sprint: number;
    builderPrimary: number;
    builderSecondary: number;
    scalePrimary: number;
    scaleSecondary: number;
  };
}

export function getDefaultSandboxPolicyConfig(): SandboxPolicyConfig {
  return {
    updatedAt: new Date(0).toISOString(),
    standardOverflowCentsPerHour: DEFAULT_STANDARD_OVERFLOW_CENTS_PER_HOUR,
    heavyOverflowCentsPerHour: DEFAULT_HEAVY_OVERFLOW_CENTS_PER_HOUR,
    ultraOverflowCentsPerHour: DEFAULT_ULTRA_OVERFLOW_CENTS_PER_HOUR,
    includedHoursByPlan: {
      free: 2,
      sprint_weekly: 6,
      sprint_monthly: 12,
      builder_weekly: 10,
      builder_monthly: 20,
      scale_weekly: 20,
      scale_monthly: 60,
    },
    maxConcurrentVmsByTier: {
      free: 1,
      sprint: 1,
      builder: 3,
      scale: 6,
    },
    maxConcurrentVcpusByTier: {
      free: 1,
      sprint: 1,
      builder: 3,
      scale: 8,
    },
    idleDestroySeconds: {
      free: 120,
      sprint: 180,
      builderPrimary: 180,
      builderSecondary: 60,
      scalePrimary: 300,
      scaleSecondary: 90,
    },
  };
}

export function getIncludedSandboxSecondsForPlan(
  planId: string | null | undefined,
  config?: SandboxPolicyConfig,
): number {
  const plan = getPlanDefinition(planId);
  const overrideHours = config?.includedHoursByPlan?.[plan.id];
  const hours =
    typeof overrideHours === "number" &&
    Number.isFinite(overrideHours) &&
    overrideHours >= 0
      ? overrideHours
      : plan.sandboxHoursCap;
  return Math.round(hours * 3600);
}

/**
 * Returns the vCPU-hour burn weight for a Boxd machine size:
 * - 1x4 (1 vCPU / 4 GiB) => 1x
 * - 2x8 (2 vCPU / 8 GiB) => 2x
 * - 4x16 (4 vCPU / 16 GiB) => 4x
 */
export function getSandboxVcpuWeight(
  sandboxSizeOrTier:
    | BoxdSizeId
    | SandboxComputeTier
    | string
    | null
    | undefined,
  vcpus?: number | null,
): 1 | 2 | 4 {
  if (
    sandboxSizeOrTier === "4x16" ||
    (typeof vcpus === "number" && vcpus >= 4)
  ) {
    return BOXD_SIZE_SPECS["4x16"].weight;
  }
  if (
    sandboxSizeOrTier === "2x8" ||
    sandboxSizeOrTier === "heavy" ||
    (typeof vcpus === "number" && vcpus >= 2)
  ) {
    return BOXD_SIZE_SPECS["2x8"].weight;
  }
  return BOXD_SIZE_SPECS["1x4"].weight;
}

export function getOverflowRateCentsPerHour(
  sandboxSizeOrTier:
    | BoxdSizeId
    | SandboxComputeTier
    | string
    | null
    | undefined,
  config?: SandboxPolicyConfig,
  vcpus?: number | null,
): number {
  const weight = getSandboxVcpuWeight(sandboxSizeOrTier, vcpus);
  if (weight >= 4) {
    return (
      config?.ultraOverflowCentsPerHour ?? DEFAULT_ULTRA_OVERFLOW_CENTS_PER_HOUR
    );
  }
  if (weight >= 2) {
    return (
      config?.heavyOverflowCentsPerHour ?? DEFAULT_HEAVY_OVERFLOW_CENTS_PER_HOUR
    );
  }
  return (
    config?.standardOverflowCentsPerHour ??
    DEFAULT_STANDARD_OVERFLOW_CENTS_PER_HOUR
  );
}

export interface SandboxMeteringSliceInput {
  planId: string | null | undefined;
  isAdmin?: boolean;
  /** Wall-clock elapsed seconds for this metering slice. */
  elapsedSeconds: number;
  /** Already-consumed vCPU-equivalent seconds earlier in the current cycle. */
  priorWeightedSecondsInCycle: number;
  /** Boxd machine size ("1x4" | "2x8" | "4x16") or legacy compute tier ("standard" | "heavy"). */
  sandboxSize?: BoxdSizeId | string | null;
  sandboxTier?: SandboxComputeTier | string | null;
  vcpus?: number | null;
  /** User's current plan balance (expiring cycle credits), in cents. */
  planBalanceCents: number;
  /** User's current Extra Credits balance (never-expiring), in cents. */
  extraCreditsCents: number;
  config?: SandboxPolicyConfig;
}

export interface SandboxMeteringSliceResult {
  /** Weighted (1-vCPU-equivalent) seconds consumed by this slice. */
  weightedSeconds: number;
  /** Weighted seconds covered by included $0-drain allowance. */
  includedWeightedSeconds: number;
  /** Weighted seconds billed in overflow mode. */
  overflowWeightedSeconds: number;
  /** Billing mode after this slice. */
  billingMode: "included" | "overflow" | "blocked";
  /** Total overflow charge in USD cents (clamped so wallet never drops below $0). */
  overflowChargeCents: number;
  /** Portion drawn from plan_balance_cents first. */
  deductedFromPlanCents: number;
  /** Portion drawn from extra_credits_cents second (FEFO). */
  deductedFromExtraCents: number;
  /** Remaining plan balance after deduction. */
  remainingPlanBalanceCents: number;
  /** Remaining Extra Credits balance after deduction. */
  remainingExtraCreditsCents: number;
  /** True when both included hours and total wallet are exhausted (stop VM & block Boxd). */
  shouldStopAndBlockBoxd: boolean;
  /** Structured error code when blocked. */
  errorCode: "SANDBOX_CAP_REACHED" | null;
}

/**
 * Pure, deterministic metering calculation for the "No separate sandbox bill"
 * included-hours + automatic balance overflow model.
 *
 * Guarantees:
 * - Negative, zero, NaN, or Infinity durations safely produce 0 charge.
 * - While within included 1-vCPU-equivalent seconds, cost is strictly $0.
 * - Free tier has a hard cap (no balance overflow).
 * - Paid tiers seamlessly overflow into `planBalanceCents` first, then
 *   `extraCreditsCents`, never overdrawing below $0.00.
 * - Once both included hours and total wallet hit $0, `shouldStopAndBlockBoxd`
 *   becomes true so the reaper snapshots to R2 & stops the VM cleanly.
 */
export function evaluateSandboxMeteringSlice(
  input: SandboxMeteringSliceInput,
): SandboxMeteringSliceResult {
  const safeElapsed =
    typeof input.elapsedSeconds === "number" &&
    Number.isFinite(input.elapsedSeconds) &&
    input.elapsedSeconds > 0
      ? input.elapsedSeconds
      : 0;
  const safePrior =
    typeof input.priorWeightedSecondsInCycle === "number" &&
    Number.isFinite(input.priorWeightedSecondsInCycle) &&
    input.priorWeightedSecondsInCycle > 0
      ? input.priorWeightedSecondsInCycle
      : 0;
  const safePlanBal =
    typeof input.planBalanceCents === "number" &&
    Number.isFinite(input.planBalanceCents) &&
    input.planBalanceCents > 0
      ? Math.floor(input.planBalanceCents)
      : 0;
  const safeExtraBal =
    typeof input.extraCreditsCents === "number" &&
    Number.isFinite(input.extraCreditsCents) &&
    input.extraCreditsCents > 0
      ? Math.floor(input.extraCreditsCents)
      : 0;

  const policy = getSandboxPlanPolicy(input.planId, Boolean(input.isAdmin));
  const includedCapSeconds = getIncludedSandboxSecondsForPlan(
    input.planId,
    input.config,
  );
  const weight = getSandboxVcpuWeight(
    input.sandboxSize ?? input.sandboxTier,
    input.vcpus,
  );
  const weightedSeconds = Math.floor(safeElapsed * weight);

  const remainingIncludedBefore = Math.max(0, includedCapSeconds - safePrior);
  const includedWeightedSeconds = Math.min(
    weightedSeconds,
    remainingIncludedBefore,
  );
  const overflowWeightedSeconds = Math.max(
    0,
    weightedSeconds - includedWeightedSeconds,
  );

  // Still inside included $0-drain sandbox hours
  if (overflowWeightedSeconds === 0) {
    const atHardFreeCap =
      !policy.overflowAllowed &&
      safePrior + weightedSeconds >= includedCapSeconds;
    return {
      weightedSeconds,
      includedWeightedSeconds,
      overflowWeightedSeconds: 0,
      billingMode: atHardFreeCap ? "blocked" : "included",
      overflowChargeCents: 0,
      deductedFromPlanCents: 0,
      deductedFromExtraCents: 0,
      remainingPlanBalanceCents: safePlanBal,
      remainingExtraCreditsCents: safeExtraBal,
      shouldStopAndBlockBoxd: atHardFreeCap,
      errorCode: atHardFreeCap ? "SANDBOX_CAP_REACHED" : null,
    };
  }

  // Free tier: hard cap, no balance overflow
  if (!policy.overflowAllowed) {
    return {
      weightedSeconds,
      includedWeightedSeconds,
      overflowWeightedSeconds,
      billingMode: "blocked",
      overflowChargeCents: 0,
      deductedFromPlanCents: 0,
      deductedFromExtraCents: 0,
      remainingPlanBalanceCents: safePlanBal,
      remainingExtraCreditsCents: safeExtraBal,
      shouldStopAndBlockBoxd: true,
      errorCode: "SANDBOX_CAP_REACHED",
    };
  }

  const totalWalletCents = safePlanBal + safeExtraBal;
  if (totalWalletCents <= 0) {
    return {
      weightedSeconds,
      includedWeightedSeconds,
      overflowWeightedSeconds,
      billingMode: "blocked",
      overflowChargeCents: 0,
      deductedFromPlanCents: 0,
      deductedFromExtraCents: 0,
      remainingPlanBalanceCents: 0,
      remainingExtraCreditsCents: 0,
      shouldStopAndBlockBoxd: true,
      errorCode: "SANDBOX_CAP_REACHED",
    };
  }

  // Compute overflow charge from the wall-clock overflow seconds at the size's
  // configured hourly rate ($0.12/hr 1x4, $0.24/hr 2x8, $0.48/hr 4x16).
  const overflowWallSeconds = overflowWeightedSeconds / weight;
  const sizeRateCentsPerHr = getOverflowRateCentsPerHour(
    input.sandboxSize ?? input.sandboxTier,
    input.config,
    input.vcpus,
  );
  const rawChargeCents = Math.max(
    1,
    Math.round((overflowWallSeconds / 3600) * sizeRateCentsPerHr),
  );
  const actualChargeCents = Math.min(rawChargeCents, totalWalletCents);
  const deductedFromPlanCents = Math.min(actualChargeCents, safePlanBal);
  const deductedFromExtraCents = actualChargeCents - deductedFromPlanCents;
  const remainingPlanBalanceCents = safePlanBal - deductedFromPlanCents;
  const remainingExtraCreditsCents = safeExtraBal - deductedFromExtraCents;
  const exhaustedAfter =
    remainingPlanBalanceCents + remainingExtraCreditsCents <= 0;

  return {
    weightedSeconds,
    includedWeightedSeconds,
    overflowWeightedSeconds,
    billingMode: exhaustedAfter ? "blocked" : "overflow",
    overflowChargeCents: actualChargeCents,
    deductedFromPlanCents,
    deductedFromExtraCents,
    remainingPlanBalanceCents,
    remainingExtraCreditsCents,
    shouldStopAndBlockBoxd: exhaustedAfter,
    errorCode: exhaustedAfter ? "SANDBOX_CAP_REACHED" : null,
  };
}

export interface ActiveVmLeaseDescriptor {
  handle: string;
  sessionIds: string[];
  lastActivityAtMs: number;
  isBusy: boolean;
}

export interface TieredIdleDestroyEvaluation {
  handle: string;
  tier: "primary" | "secondary";
  idleSeconds: number;
  thresholdSeconds: number;
  shouldDestroy: boolean;
}

/**
 * Evaluates tiered aggressive auto-destroy across a user's active VMs:
 * - Most recently active VM is `"primary"` (Builder: 180s, Scale: 300s, Sprint: 180s, Free: 120s).
 * - Extra active VMs (slots #2..N) are `"secondary"` (Builder: 60s, Scale: 90s).
 * - Busy VMs with an active running tool command are NEVER destroyed.
 */
export function evaluateTieredIdleDestroy(params: {
  planId: string | null | undefined;
  isAdmin?: boolean;
  leases: ActiveVmLeaseDescriptor[];
  nowMs?: number;
  config?: SandboxPolicyConfig;
}): TieredIdleDestroyEvaluation[] {
  const nowMs = params.nowMs ?? Date.now();
  const policy = getSandboxPlanPolicy(params.planId, Boolean(params.isAdmin));
  const plan = getPlanDefinition(params.planId);

  let primaryThreshold = policy.autoDestroySeconds;
  let secondaryThreshold = policy.secondaryAutoDestroySeconds;
  if (params.config?.idleDestroySeconds) {
    const cfg = params.config.idleDestroySeconds;
    if (plan.tier === "free") {
      primaryThreshold = cfg.free;
      secondaryThreshold = cfg.free;
    } else if (plan.tier === "sprint") {
      primaryThreshold = cfg.sprint;
      secondaryThreshold = cfg.sprint;
    } else if (plan.tier === "builder") {
      primaryThreshold = cfg.builderPrimary;
      secondaryThreshold = cfg.builderSecondary;
    } else if (plan.tier === "scale") {
      primaryThreshold = cfg.scalePrimary;
      secondaryThreshold = cfg.scaleSecondary;
    }
  }

  // Sort most recently active first so slot #0 is always the primary warm VM
  const sorted = [...params.leases].sort(
    (a, b) => b.lastActivityAtMs - a.lastActivityAtMs,
  );

  return sorted.map((lease, index) => {
    const tier: "primary" | "secondary" = index === 0 ? "primary" : "secondary";
    const thresholdSeconds =
      tier === "primary" ? primaryThreshold : secondaryThreshold;
    const idleSeconds = Math.max(0, (nowMs - lease.lastActivityAtMs) / 1000);
    const shouldDestroy = !lease.isBusy && idleSeconds >= thresholdSeconds;
    return {
      handle: lease.handle,
      tier,
      idleSeconds,
      thresholdSeconds,
      shouldDestroy,
    };
  });
}

/**
 * Checks whether a user can boot a new Boxd VM right now (pre-flight gate).
 * Returns `{ allowed: true, billingMode }` or `{ allowed: false, code: "SANDBOX_CAP_REACHED", reason }`.
 */
export function canBootBoxdSandbox(params: {
  planId: string | null | undefined;
  isAdmin?: boolean;
  cycleWeightedSeconds: number;
  planBalanceCents: number;
  extraCreditsCents: number;
  config?: SandboxPolicyConfig;
}):
  | { allowed: true; billingMode: "included" | "overflow" }
  | { allowed: false; code: "SANDBOX_CAP_REACHED"; reason: string } {
  if (params.isAdmin) {
    return { allowed: true, billingMode: "included" };
  }
  const policy = getSandboxPlanPolicy(params.planId, false);
  const includedCapSeconds = getIncludedSandboxSecondsForPlan(
    params.planId,
    params.config,
  );

  if (params.cycleWeightedSeconds < includedCapSeconds) {
    return { allowed: true, billingMode: "included" };
  }

  if (!policy.overflowAllowed) {
    return {
      allowed: false,
      code: "SANDBOX_CAP_REACHED",
      reason:
        "You've used your 2 included sandbox hours on Free. Upgrade to Sprint Weekly ($1.50 / 7d) for 6h included Linux VM hours, or keep chatting on :free models with virtual_bash.",
    };
  }

  const totalWallet =
    Math.max(0, params.planBalanceCents) +
    Math.max(0, params.extraCreditsCents);
  if (totalWallet > 0) {
    return { allowed: true, billingMode: "overflow" };
  }

  return {
    allowed: false,
    code: "SANDBOX_CAP_REACHED",
    reason:
      "Included sandbox hours and wallet balance are both exhausted. Add $5 Extra Credits or upgrade your plan to keep booting Linux VMs (virtual_bash on :free models remains available at $0).",
  };
}
