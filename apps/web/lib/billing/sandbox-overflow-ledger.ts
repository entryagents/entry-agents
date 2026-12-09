import "server-only";

import { and, eq, gte, sql } from "drizzle-orm";
import { generateId } from "ai";
import { db } from "@/lib/db/client";
import { creditTransactions, sessions, users } from "@/lib/db/schema";
import { getUserCreditBreakdown } from "./credit-ledger";
import { spendFromLots } from "./credit-lots";
import { getPlanDefinition } from "./plans";
import {
  canBootBoxdSandbox,
  evaluateSandboxMeteringSlice,
  getIncludedSandboxSecondsForPlan,
  type SandboxMeteringSliceResult,
} from "./sandbox-metering";
import { getSandboxPolicyConfig } from "./sandbox-policy-store";
import type { SandboxComputeTier } from "./sandbox-limits";

export interface UserSandboxUsageSummary {
  includedHours: number;
  includedSeconds: number;
  usedWeightedSeconds: number;
  usedHours: number;
  overflowCentsThisCycle: number;
  billingMode: "included" | "overflow" | "blocked";
  standardOverflowCentsPerHour: number;
  heavyOverflowCentsPerHour: number;
}

/**
 * Computes a user's current-cycle weighted (1-vCPU-equivalent) sandbox usage
 * and billing mode (`included` | `overflow` | `blocked`) from persisted
 * sandbox lifecycle/session records and `sandbox_overflow` ledger debits.
 */
export async function getUserSandboxUsageSummary(params: {
  userId: string;
  planId: string | null | undefined;
  isAdmin?: boolean;
  billingCycleAnchor?: Date | string | null;
}): Promise<UserSandboxUsageSummary> {
  const policyConfig = await getSandboxPolicyConfig();
  const plan = getPlanDefinition(params.planId);
  const includedSeconds = getIncludedSandboxSecondsForPlan(
    plan.id,
    policyConfig,
  );
  const includedHours = Number((includedSeconds / 3600).toFixed(2));

  const cycleDays = plan.cycleDays ?? 30;
  const cycleStart = params.billingCycleAnchor
    ? new Date(params.billingCycleAnchor)
    : new Date(Date.now() - cycleDays * 24 * 60 * 60 * 1000);

  const [overflowAgg, sessionRows, breakdown] = await Promise.all([
    db
      .select({
        totalCents: sql<number>`coalesce(sum(abs(${creditTransactions.amountCents})), 0)::int`,
      })
      .from(creditTransactions)
      .where(
        and(
          eq(creditTransactions.userId, params.userId),
          eq(creditTransactions.type, "sandbox_overflow"),
          gte(creditTransactions.createdAt, cycleStart),
        ),
      ),
    db
      .select({
        createdAt: sessions.createdAt,
        lastActivityAt: sessions.lastActivityAt,
        sandboxState: sessions.sandboxState,
      })
      .from(sessions)
      .where(
        and(
          eq(sessions.userId, params.userId),
          gte(sessions.updatedAt, cycleStart),
        ),
      ),
    getUserCreditBreakdown(params.userId, { isAdmin: Boolean(params.isAdmin) }),
  ]);

  // Estimate weighted active seconds across sessions in the current cycle
  let usedWeightedSeconds = 0;
  for (const row of sessionRows) {
    if (!row.sandboxState) continue;
    const startMs = row.createdAt ? row.createdAt.getTime() : 0;
    const endMs = row.lastActivityAt ? row.lastActivityAt.getTime() : startMs;
    const spanSeconds = Math.max(
      0,
      Math.min(24 * 3600, (endMs - startMs) / 1000),
    );
    usedWeightedSeconds += Math.round(spanSeconds);
  }

  const overflowCentsThisCycle = Number(overflowAgg[0]?.totalCents ?? 0);
  // If overflow charges already occurred, usedWeightedSeconds is at least includedSeconds + billed overflow
  if (overflowCentsThisCycle > 0) {
    const billedOverflowSec = Math.round(
      (overflowCentsThisCycle /
        Math.max(1, policyConfig.standardOverflowCentsPerHour)) *
        3600,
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

  return {
    includedHours,
    includedSeconds,
    usedWeightedSeconds,
    usedHours: Number((usedWeightedSeconds / 3600).toFixed(2)),
    overflowCentsThisCycle,
    billingMode,
    standardOverflowCentsPerHour: policyConfig.standardOverflowCentsPerHour,
    heavyOverflowCentsPerHour: policyConfig.heavyOverflowCentsPerHour,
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
    sandboxTier: params.sandboxTier,
    vcpus: params.vcpus,
    planBalanceCents: breakdown.planCreditCents,
    extraCreditsCents: breakdown.purchasedCreditCents,
    config: policyConfig,
  });

  if (slice.overflowChargeCents > 0 && !params.isAdmin) {
    const debitCents = slice.overflowChargeCents;
    await db.transaction(async (tx) => {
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
      const specLabel =
        params.sandboxTier === "heavy" || (params.vcpus ?? 1) >= 2
          ? "2 vCPU / 4 GiB"
          : "1 vCPU / 2 GiB";

      await tx.insert(creditTransactions).values({
        id: generateId(),
        userId: params.userId,
        type: "sandbox_overflow",
        amountCents: -debitCents,
        balanceAfterCents: balanceAfter,
        description: `Sandbox overflow (${specLabel} · ${Math.round(slice.overflowWeightedSeconds / 60)}m)`,
        billingReference: `sandbox:${params.sessionId}:${Date.now()}`,
      });
    });
  }

  return slice;
}
