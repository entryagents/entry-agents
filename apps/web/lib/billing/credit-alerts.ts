import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { users } from "@/lib/db/schema";
import { sendCreditsDepletedEmail } from "@/lib/email/client";
import { getPlanDefinition } from "./plans";

export type CreditUsageAlertStage = 100;

/**
 * Only notify users when their credit grant is 100% exhausted (<= 0 cents).
 */
export function evaluateCreditUsageStage(input: {
  planId: string | null | undefined;
  creditBalanceCents: number;
}): CreditUsageAlertStage | null {
  if (input.creditBalanceCents <= 0) {
    return 100;
  }
  return null;
}

/**
 * Best-effort credit exhaustion alert (100% only).
 * Strictly DB-idempotent per (userId, billing cycle) via `email_logs`.
 */
export async function maybeNotifyCreditUsageStage(
  userId: string,
  balanceAfterCents: number,
): Promise<void> {
  try {
    if (balanceAfterCents > 0) {
      return;
    }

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

    const plan = getPlanDefinition(row.plan);
    const cycleKey = row.billingCycleAnchor
      ? row.billingCycleAnchor.toISOString().slice(0, 10)
      : "free";

    await sendCreditsDepletedEmail({
      userId,
      planName: plan.name,
      cycleKey,
    });
  } catch (err) {
    console.warn("[billing] Best-effort credit exhausted alert failed:", err);
  }
}
