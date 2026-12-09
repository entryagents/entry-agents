import { getServerSession } from "@/lib/session/get-server-session";
import {
  enforcePlanExpiry,
  getUsageWindowTotals,
  getUserCreditBreakdown,
} from "@/lib/billing/credit-ledger";
import { isUserAdmin } from "@/lib/db/users";
import { addOneCalendarMonth, getPlanDefinition } from "@/lib/billing/plans";

/**
 * Lightweight "what plan am I on / how much credit do I have left" read,
 * used by the sidebar balance widget and /settings/billing.
 */
export async function GET() {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }

  // OWN expiry enforcement (see enforcePlanExpiry): a lapsed
  // subscriber's plan reverts to Free on their next billing-page visit,
  // not just on their next chat turn. Admins are exempt.
  const isAdmin = await isUserAdmin(session.user.id).catch(() => false);
  const state = await enforcePlanExpiry(session.user.id, { isAdmin });
  if (!state) {
    return Response.json({ error: "User not found" }, { status: 404 });
  }

  const plan = getPlanDefinition(state.plan);
  const breakdown = await getUserCreditBreakdown(session.user.id, { isAdmin });

  let usageWindows: {
    mode?: "rolling" | "fixed";
    fiveHour: {
      usedCents: number;
      limitCents: number;
      resetsAt?: string | null;
    };
    weekly: { usedCents: number; limitCents: number; resetsAt?: string | null };
    monthly: {
      usedCents: number;
      limitCents: number;
      resetsAt?: string | null;
    };
  } | null = null;
  if (plan.usageWindows) {
    const totals = await getUsageWindowTotals(session.user.id);
    usageWindows = {
      mode: totals.mode ?? "rolling",
      fiveHour: {
        usedCents: totals.last5HoursCents,
        limitCents: plan.usageWindows.fiveHourLimitCents,
        resetsAt: totals.resetsAt5h ?? null,
      },
      weekly: {
        usedCents: totals.last7DaysCents,
        limitCents: plan.usageWindows.weeklyLimitCents,
        resetsAt: totals.resetsAt7d ?? null,
      },
      monthly: {
        usedCents: totals.last30DaysCents,
        limitCents: plan.usageWindows.monthlyLimitCents,
        resetsAt: totals.resetsAt30d ?? null,
      },
    };
  }

  const anchorDate = state.billingCycleAnchor
    ? new Date(state.billingCycleAnchor)
    : null;
  const isPaidPlan = state.plan && state.plan !== "free";
  const expiresAt =
    anchorDate && isPaidPlan
      ? addOneCalendarMonth(anchorDate).toISOString()
      : null;

  const { getSandboxPlanPolicy } = await import("@/lib/billing/sandbox-limits");
  const { getUserSandboxUsageSummary } =
    await import("@/lib/billing/sandbox-overflow-ledger");
  const sandboxPolicy = getSandboxPlanPolicy(state.plan, isAdmin);
  const sandboxUsage = await getUserSandboxUsageSummary({
    userId: session.user.id,
    planId: state.plan,
    isAdmin,
    billingCycleAnchor: anchorDate,
  }).catch(() => null);

  let dailyPromptsUsed: number | null = null;
  if (typeof plan.dailyPromptLimit === "number" && plan.dailyPromptLimit > 0) {
    try {
      const [{ and, eq, gte, sql }, { db }, { usageEvents }] =
        await Promise.all([
          import("drizzle-orm"),
          import("@/lib/db/client"),
          import("@/lib/db/schema"),
        ]);
      const now = new Date();
      const utcStart = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
      );
      const [row] = await db
        .select({
          count: sql<number>`count(*)::int`,
        })
        .from(usageEvents)
        .where(
          and(
            eq(usageEvents.userId, session.user.id),
            gte(usageEvents.createdAt, utcStart),
          ),
        );
      dailyPromptsUsed = Number(row?.count ?? 0);
    } catch {
      dailyPromptsUsed = null;
    }
  }

  return Response.json(
    {
      plan: state.plan,
      planName: plan.name,
      creditBalanceCents: state.creditBalanceCents,
      creditGrantCents: plan.creditGrantCents,
      planCreditCents: breakdown.planCreditCents,
      freeCreditCents: breakdown.freeCreditCents,
      giftedCreditCents: breakdown.giftedCreditCents,
      topUpBalanceCents: breakdown.purchasedCreditCents,
      freeExpiresAt: breakdown.freeExpiresAt,
      giftedExpiresAt: breakdown.giftedExpiresAt,
      topUpExpiresAt: breakdown.purchasedExpiresAt,
      billingCycleAnchor: anchorDate?.toISOString() ?? null,
      expiresAt,
      usageWindows,
      maxConcurrentVms: sandboxPolicy.maxConcurrentActiveVms,
      heavyVmAllowed: sandboxPolicy.heavyVmAllowed,
      sandboxUsage,
      dailyPromptLimit: plan.dailyPromptLimit ?? null,
      dailyPromptsUsed,
    },
    {
      headers: {
        "Cache-Control": "private, no-store, no-cache, must-revalidate",
      },
    },
  );
}
