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
export async function GET(req: Request) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }
  const detectedCurrency: "NGN" | "USD" =
    req.headers.get("x-vercel-ip-country")?.trim().toUpperCase() === "NG"
      ? "NGN"
      : "USD";

  // OWN expiry enforcement (see enforcePlanExpiry): a lapsed
  // subscriber's plan reverts to Free on their next billing-page visit,
  // not just on their next chat turn. Admins are exempt.
  let isAdmin: boolean;
  try {
    isAdmin = await isUserAdmin(session.user.id);
  } catch {
    // Role lookup failure must not downgrade an administrator through
    // enforcePlanExpiry on an ordinary sidebar read.
    return Response.json(
      { error: "Billing account temporarily unavailable" },
      { status: 503 },
    );
  }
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

  const [{ eq }, { db }, { users }] = await Promise.all([
    import("drizzle-orm"),
    import("@/lib/db/client"),
    import("@/lib/db/schema"),
  ]);
  const [userMeta] = await db
    .select({
      billingAnchorAt: users.billingAnchorAt,
      currentPeriodStart: users.currentPeriodStart,
      currentPeriodEnd: users.currentPeriodEnd,
      subscriptionStatus: users.subscriptionStatus,
      cancelAtPeriodEnd: users.cancelAtPeriodEnd,
      autoStepDownOnOverflow: users.autoStepDownOnOverflow,
    })
    .from(users)
    .where(eq(users.id, session.user.id))
    .limit(1);

  const anchorDate = state.billingCycleAnchor
    ? new Date(state.billingCycleAnchor)
    : null;
  const isPaidPlan = state.plan && state.plan !== "free";
  const { resolveBillingPeriod } =
    await import("@/lib/billing/cycle-boundaries");
  const resolvedPeriod =
    isPaidPlan && (anchorDate || userMeta?.currentPeriodEnd)
      ? resolveBillingPeriod({
          cadence: plan.cadence,
          billingAnchorAt: userMeta?.billingAnchorAt ?? anchorDate,
          bachs:
            userMeta?.currentPeriodStart && userMeta?.currentPeriodEnd
              ? {
                  currentPeriodStart: userMeta.currentPeriodStart,
                  currentPeriodEnd: userMeta.currentPeriodEnd,
                }
              : null,
        })
      : null;
  const expiresAt = resolvedPeriod
    ? resolvedPeriod.periodEnd.toISOString()
    : anchorDate && isPaidPlan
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
    billingAnchorAt: userMeta?.billingAnchorAt,
    currentPeriodStart: userMeta?.currentPeriodStart,
    currentPeriodEnd: userMeta?.currentPeriodEnd,
  }).catch(() => null);

  let dailyPromptsUsed: number | null = null;
  if (typeof plan.dailyPromptLimit === "number" && plan.dailyPromptLimit > 0) {
    try {
      const [{ and, gte, sql }, { usageEvents }] = await Promise.all([
        import("drizzle-orm"),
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
      isAdmin,
      planName: plan.name,
      creditBalanceCents: state.creditBalanceCents,
      creditGrantCents: plan.creditGrantCents,
      planCreditCents: breakdown.planCreditCents,
      freeCreditCents: breakdown.freeCreditCents,
      giftedCreditCents: breakdown.giftedCreditCents,
      topUpBalanceCents: breakdown.purchasedCreditCents,
      freeExpiresAt: breakdown.freeExpiresAt,
      giftedExpiresAt: breakdown.giftedExpiresAt,
      topUpExpiresAt: null,
      billingCycleAnchor: anchorDate?.toISOString() ?? null,
      currentPeriodStart: resolvedPeriod?.periodStart.toISOString() ?? null,
      currentPeriodEnd: resolvedPeriod?.periodEnd.toISOString() ?? null,
      subscriptionStatus: userMeta?.subscriptionStatus ?? null,
      cancelAtPeriodEnd: Boolean(userMeta?.cancelAtPeriodEnd),
      autoStepDownOnOverflow: userMeta?.autoStepDownOnOverflow ?? true,
      expiresAt,
      usageWindows,
      maxConcurrentVms: sandboxPolicy.maxConcurrentActiveVms,
      maxConcurrentVcpus: sandboxPolicy.maxConcurrentVcpus,
      allowedSandboxSizes: sandboxPolicy.allowedSizes,
      heavyVmAllowed: sandboxPolicy.heavyVmAllowed,
      sandboxUsage,
      dailyPromptLimit: plan.dailyPromptLimit ?? null,
      dailyPromptsUsed,
      detectedCurrency,
    },
    {
      headers: {
        "Cache-Control": "private, no-store, no-cache, must-revalidate",
      },
    },
  );
}

export async function PATCH(req: Request) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }

  let body: { autoStepDownOnOverflow?: unknown };
  try {
    body = (await req.json()) as { autoStepDownOnOverflow?: unknown };
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (typeof body.autoStepDownOnOverflow !== "boolean") {
    return Response.json(
      { error: "Expected { autoStepDownOnOverflow: boolean }" },
      { status: 400 },
    );
  }

  const [{ eq }, { db }, { users }] = await Promise.all([
    import("drizzle-orm"),
    import("@/lib/db/client"),
    import("@/lib/db/schema"),
  ]);

  await db
    .update(users)
    .set({
      autoStepDownOnOverflow: body.autoStepDownOnOverflow,
      updatedAt: new Date(),
    })
    .where(eq(users.id, session.user.id));

  return Response.json({
    ok: true,
    autoStepDownOnOverflow: body.autoStepDownOnOverflow,
  });
}
