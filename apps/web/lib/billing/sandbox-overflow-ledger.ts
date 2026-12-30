import "server-only";

import { and, eq, gte, isNotNull, lt, lte, sql } from "drizzle-orm";
import { generateId } from "ai";
import { db } from "@/lib/db/client";
import {
  creditTransactions,
  creditLots,
  projects,
  sessions,
  users,
  workflowRuns,
} from "@/lib/db/schema";
import {
  getUserCreditBreakdown,
  type UserCreditBreakdown,
} from "./credit-ledger";
import { prepareLots, spendFromLots } from "./credit-lots";
import {
  assertNoActiveSharedCreditHoldTx,
  sharedCreditHoldAuthorityReady,
} from "./shared-credit-hold-authority";
import {
  resolveFreeSandboxAnchor,
  resolveSandboxUsagePeriod,
} from "./cycle-boundaries";
import { getPlanDefinition } from "./plans";
import {
  BOXD_SIZE_SPECS,
  normalizeBoxdSizeId,
  type BoxdSizeId,
  type SandboxComputeTier,
} from "./sandbox-limits";
import {
  canBootBoxdSandbox,
  DEFAULT_ULTRA_OVERFLOW_CENTS_PER_HOUR,
  evaluateSandboxMeteringSlice,
  getIncludedSandboxSecondsForPlan,
  type SandboxMeteringSliceResult,
} from "./sandbox-metering";
import { getSandboxPolicyConfig } from "./sandbox-policy-store";
import {
  computeSandboxRunway,
  type SandboxRunwaySnapshot,
} from "./sandbox-runway";

export interface UserSandboxUsageSummary {
  includedHours: number;
  includedSeconds: number;
  usedWeightedSeconds: number;
  usedHours: number;
  overflowCentsThisCycle: number;
  billingMode: "included" | "overflow" | "blocked";
  standardOverflowCentsPerHour: number;
  heavyOverflowCentsPerHour: number;
  ultraOverflowCentsPerHour: number;
  periodStart: string;
  periodEnd: string;
  runway: SandboxRunwaySnapshot;
}

type UserSandboxUsageSummaryParams = {
  userId: string;
  planId: string | null | undefined;
  isAdmin?: boolean;
  billingCycleAnchor?: Date | string | null;
  billingAnchorAt?: Date | string | null;
  currentPeriodStart?: Date | string | null;
  currentPeriodEnd?: Date | string | null;
  activeTotalVcpus?: number;
};

/**
 * Computes a user's current-cycle weighted (vCPU-equivalent) sandbox usage,
 * live integer runway across 1x4 / 2x8 / 4x16, and billing mode
 * (`included` | `overflow` | `blocked`) anchored to `[periodStart, periodEnd)`.
 * Admission and metering always load a fresh credit breakdown.
 */
export function getUserSandboxUsageSummary(
  params: UserSandboxUsageSummaryParams,
): Promise<UserSandboxUsageSummary> {
  return computeUserSandboxUsageSummary(params, () =>
    getUserCreditBreakdown(params.userId, { isAdmin: Boolean(params.isAdmin) }),
  );
}

/**
 * Presentation only: reuse the billing route's already-loaded, same-owner
 * breakdown so the balances and runway in that response agree. Never use
 * this entry point to admit, extend, or charge a workspace.
 */
export function getUserSandboxUsageSummaryForBillingDisplay(
  params: UserSandboxUsageSummaryParams,
  breakdown: UserCreditBreakdown,
): Promise<UserSandboxUsageSummary> {
  return computeUserSandboxUsageSummary(params, () =>
    Promise.resolve(breakdown),
  );
}

async function computeUserSandboxUsageSummary(
  params: UserSandboxUsageSummaryParams,
  loadBreakdown: () => Promise<UserCreditBreakdown>,
): Promise<UserSandboxUsageSummary> {
  const policyConfig = await getSandboxPolicyConfig();
  const plan = getPlanDefinition(params.planId);
  const includedSeconds = getIncludedSandboxSecondsForPlan(
    plan.id,
    policyConfig,
  );
  const includedHours = Number((includedSeconds / 3600).toFixed(2));

  // Older Free accounts may lack a stable epoch, or carry provider dates
  // from an ended pass. Never anchor their allowance to every request's now.
  let allowanceAnchor = params.billingAnchorAt;
  if (plan.cadence === "free") {
    const [owner] = await db
      .select({
        plan: users.plan,
        createdAt: users.createdAt,
        billingAnchorAt: users.billingAnchorAt,
      })
      .from(users)
      .where(eq(users.id, params.userId))
      .limit(1);
    if (!owner || getPlanDefinition(owner.plan).cadence !== "free")
      throw new Error("Sandbox allowance changed; retry with current plan");
    const now = new Date();
    // Legacy downgraded rows (including manual passes) can retain stale
    // anchors. Actual expired paid lots are stronger than status metadata.
    const [priorPaid] = await db
      .select({
        endedAt: sql<Date | null>`max(${creditLots.expiresAt})`,
      })
      .from(creditLots)
      .where(
        and(
          eq(creditLots.userId, params.userId),
          eq(creditLots.kind, "plan"),
          lte(creditLots.expiresAt, now),
        ),
      );
    allowanceAnchor = resolveFreeSandboxAnchor({
      accountCreatedAt: owner.createdAt,
      billingAnchorAt: owner.billingAnchorAt,
      lastPaidPassEndedAt: priorPaid?.endedAt,
      now,
    });
  }
  const period = resolveSandboxUsagePeriod({
    cadence: plan.cadence,
    billingCycleAnchor:
      plan.cadence === "free" ? null : params.billingCycleAnchor,
    billingAnchorAt: allowanceAnchor,
  });

  const [overflowAgg, runDurationAgg, breakdown] = await Promise.all([
    db
      .select({
        totalCents: sql<number>`coalesce(sum(abs(${creditTransactions.amountCents})), 0)::int`,
      })
      .from(creditTransactions)
      .where(
        and(
          eq(creditTransactions.userId, params.userId),
          eq(creditTransactions.type, "sandbox_overflow"),
          gte(creditTransactions.createdAt, period.periodStart),
          lt(creditTransactions.createdAt, period.periodEnd),
        ),
      ),
    db
      .select({
        weightedSeconds: sql<number>`coalesce(floor(sum(
          greatest(0, least(${workflowRuns.totalDurationMs}, 86400000)) *
          (case
            when ${projects.sandboxSize} = '4x16' then 4
            when ${projects.sandboxSize} = '2x8' or ${projects.sandboxTier} = 'heavy' then 2
            else 1
          end)
        ) / 1000.0), 0)::int`,
      })
      .from(workflowRuns)
      .innerJoin(sessions, eq(workflowRuns.sessionId, sessions.id))
      .leftJoin(projects, eq(sessions.projectId, projects.id))
      .where(
        and(
          eq(workflowRuns.userId, params.userId),
          gte(workflowRuns.createdAt, period.periodStart),
          lt(workflowRuns.createdAt, period.periodEnd),
          isNotNull(sessions.sandboxState),
        ),
      ),
    loadBreakdown(),
  ]);

  let usedWeightedSeconds = Math.max(
    0,
    Number(runDurationAgg[0]?.weightedSeconds ?? 0),
  );

  const overflowCentsThisCycle = Number(overflowAgg[0]?.totalCents ?? 0);
  if (overflowCentsThisCycle > 0) {
    const billedOverflowSec = Math.floor(
      (overflowCentsThisCycle * 3600) /
        Math.max(1, policyConfig.standardOverflowCentsPerHour),
    );
    usedWeightedSeconds = Math.max(
      usedWeightedSeconds,
      includedSeconds + billedOverflowSec,
    );
  }

  const bootCheck = canBootBoxdSandbox({
    planId: plan.id,
    isAdmin: params.isAdmin,
    cycleWeightedSeconds: usedWeightedSeconds,
    planBalanceCents: breakdown.planCreditCents,
    extraCreditsCents: breakdown.purchasedCreditCents,
    config: policyConfig,
  });

  const billingMode: "included" | "overflow" | "blocked" = bootCheck.allowed
    ? bootCheck.billingMode
    : "blocked";

  const ultraRate =
    policyConfig.ultraOverflowCentsPerHour ??
    DEFAULT_ULTRA_OVERFLOW_CENTS_PER_HOUR;

  const runway = computeSandboxRunway({
    includedWeightedSecondsTotal: includedSeconds,
    usedWeightedSeconds,
    walletBalanceCents:
      Math.max(0, breakdown.planCreditCents) +
      Math.max(0, breakdown.purchasedCreditCents),
    allowOverflow: plan.tier !== "free",
    activeTotalVcpus: params.activeTotalVcpus,
    overflowRatesCentsPerHour: {
      "1x4": policyConfig.standardOverflowCentsPerHour,
      "2x8": policyConfig.heavyOverflowCentsPerHour,
      "4x16": ultraRate,
    },
  });

  return {
    includedHours,
    includedSeconds,
    usedWeightedSeconds,
    usedHours: Number((usedWeightedSeconds / 3600).toFixed(2)),
    overflowCentsThisCycle,
    billingMode,
    standardOverflowCentsPerHour: policyConfig.standardOverflowCentsPerHour,
    heavyOverflowCentsPerHour: policyConfig.heavyOverflowCentsPerHour,
    ultraOverflowCentsPerHour: ultraRate,
    periodStart: period.periodStart.toISOString(),
    periodEnd: period.periodEnd.toISOString(),
    runway,
  };
}

/**
 * Reconciles a sandbox compute metering slice (called on lease teardown and
 * incrementally by the 60s sandbox reaper). Deducts overflow compute atomically
 * from `plan_balance_cents` first, then `extra_credits_cents` (FEFO), recording
 * a transparent `sandbox_overflow` ledger entry and never overdrawing below $0.
 */
export async function reconcileSandboxOverflowCharge(params: {
  userId: string;
  sessionId: string;
  planId: string | null | undefined;
  isAdmin?: boolean;
  elapsedSeconds: number;
  priorWeightedSecondsInCycle: number;
  sandboxSize?: BoxdSizeId | string | null;
  sandboxTier?: SandboxComputeTier | string | null;
  vcpus?: number | null;
}): Promise<SandboxMeteringSliceResult> {
  const [policyConfig, breakdown] = await Promise.all([
    getSandboxPolicyConfig(),
    getUserCreditBreakdown(params.userId, { isAdmin: Boolean(params.isAdmin) }),
  ]);

  const slice = evaluateSandboxMeteringSlice({
    planId: params.planId,
    isAdmin: params.isAdmin,
    elapsedSeconds: params.elapsedSeconds,
    priorWeightedSecondsInCycle: params.priorWeightedSecondsInCycle,
    sandboxSize: params.sandboxSize,
    sandboxTier: params.sandboxTier,
    vcpus: params.vcpus,
    planBalanceCents: breakdown.planCreditCents,
    extraCreditsCents: breakdown.purchasedCreditCents,
    config: policyConfig,
  });

  if (slice.overflowChargeCents > 0 && !params.isAdmin) {
    const debitCents = slice.overflowChargeCents;
    await db.transaction(async (tx) => {
      if (sharedCreditHoldAuthorityReady()) {
        // Same owner lock as every hold reservation. The old read-only
        // estimate is not permission to spend another operation's hold.
        await prepareLots(tx, params.userId);
        await assertNoActiveSharedCreditHoldTx(tx, params.userId);
      }
      const [updated] = await tx
        .update(users)
        .set({
          creditBalanceCents: sql`GREATEST(0, ${users.creditBalanceCents} - ${debitCents})`,
          updatedAt: new Date(),
        })
        .where(eq(users.id, params.userId))
        .returning({ balanceAfter: users.creditBalanceCents });

      await spendFromLots(tx, params.userId, debitCents);

      const balanceAfter = updated?.balanceAfter ?? 0;
      const resolvedSize: BoxdSizeId = params.sandboxSize
        ? normalizeBoxdSizeId(params.sandboxSize)
        : (params.vcpus ?? 1) >= 4
          ? "4x16"
          : params.sandboxTier === "heavy" || (params.vcpus ?? 1) >= 2
            ? "2x8"
            : "1x4";
      const specLabel = BOXD_SIZE_SPECS[resolvedSize].label;

      await tx.insert(creditTransactions).values({
        id: generateId(),
        userId: params.userId,
        type: "sandbox_overflow",
        amountCents: -debitCents,
        balanceAfterCents: balanceAfter,
        description: `Sandbox overflow (${specLabel} · ${Math.max(1, Math.round(slice.overflowWeightedSeconds / 60))} vCPU-min)`,
        billingReference: `sandbox:${params.sessionId}:${Date.now()}`,
      });
    });
  }

  return slice;
}
