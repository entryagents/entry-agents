import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { users } from "@/lib/db/schema";
import {
  sendCreditsDepletedEmail,
  sendLowCreditBalanceEmail,
} from "@/lib/email/client";
import { getPlanDefinition } from "./plans";

export type CreditUsageAlertStage = 70 | 90 | 100;

const FREE_PLAN_STARTER_GRANT_CENTS = 100;

/**
 * Pure threshold evaluator for staged credit alerts (70%, 90%, 100%).
 * Compares remaining spendable credits against the user's current plan
 * grant (or $1.00 starter grant on Free).
 */
export function evaluateCreditUsageStage(input: {
  planId: string | null | undefined;
  creditBalanceCents: number;
}): CreditUsageAlertStage | null {
  if (input.creditBalanceCents <= 0) {
    return 100;
  }

  const plan = getPlanDefinition(input.planId);
  const referenceBudgetCents =
    plan.creditGrantCents > 0
      ? plan.creditGrantCents
      : FREE_PLAN_STARTER_GRANT_CENTS;

  if (referenceBudgetCents <= 0) {
    return null;
  }

  const usedRatio = 1 - input.creditBalanceCents / referenceBudgetCents;
  if (usedRatio >= 0.9) {
    return 90;
  }
  if (usedRatio >= 0.7) {
    return 70;
  }
  return null;
}

/**
 * Best-effort staged credit alert dispatcher (70% -> 90% -> 100%).
 * Strictly DB-idempotent per (userId, billing cycle, stage) via `email_logs`,
 * so each stage is sent at most once per billing cycle.
 */
export async function maybeNotifyCreditUsageStage(
  userId: string,
  balanceAfterCents: number,
): Promise<void> {
  try {
    const [row] = await db
      .select({
        plan: users.plan,
        billingCycleAnchor: users.billingCycleAnchor,
        isAdmin: users.isAdmin,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!row || row.isAdmin) {
      return;
    }

    const stage = evaluateCreditUsageStage({
      planId: row.plan,
      creditBalanceCents: balanceAfterCents,
    });
    if (!stage) {
      return;
    }

    const plan = getPlanDefinition(row.plan);
    const cycleKey = row.billingCycleAnchor
      ? row.billingCycleAnchor.toISOString().slice(0, 10)
      : "free";

    if (stage === 100) {
      await sendCreditsDepletedEmail({
        userId,
        planName: plan.name,
        cycleKey,
      });
    } else {
      await sendLowCreditBalanceEmail({
        userId,
        usedPercent: stage,
        planName: plan.name,
        cycleKey,
      });
    }
  } catch (err) {
    console.warn("[billing] Best-effort credit usage alert failed:", err);
  }
}
