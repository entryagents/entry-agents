import { getServerSession } from "@/lib/session/get-server-session";
import {
  getUserBillingReceipt,
  getUsageWindowTotalsForBillingDisplay,
} from "@/lib/billing/credit-ledger";
import { getPlanDefinition } from "@/lib/billing/plans";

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

  // Entitlement, role, balance, lots and pass metadata must come from one
  // owner-locked receipt even when a collection commits during this read.
  const state = await getUserBillingReceipt(session.user.id).catch(
    () => undefined,
  );
  if (state === undefined) {
    return Response.json(
      { error: "Billing account temporarily unavailable" },
      { status: 503 },
    );
  }
  if (!state) {
    return Response.json({ error: "User not found" }, { status: 404 });
  }
  const isAdmin = state.isAdmin;
  const plan = getPlanDefinition(state.plan);
  const breakdown = state.breakdown;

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
    const totals = await getUsageWindowTotalsForBillingDisplay(
      session.user.id,
      state,
    );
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
  const { resolvePaidPassPeriod } =
    await import("@/lib/billing/cycle-boundaries");
  const resolvedPeriod = resolvePaidPassPeriod({
    cadence: plan.cadence,
    billingCycleAnchor: anchorDate,
  });
  const expiresAt = resolvedPeriod?.periodEnd.toISOString() ?? null;

  const { getSandboxPlanPolicy } = await import("@/lib/billing/sandbox-limits");
  const { getUserSandboxUsageSummaryForBillingDisplay } =
    await import("@/lib/billing/sandbox-overflow-ledger");
  const sandboxPolicy = getSandboxPlanPolicy(state.plan, isAdmin);
  const sandboxUsage = await getUserSandboxUsageSummaryForBillingDisplay(
    {
      userId: session.user.id,
      planId: state.plan,
      isAdmin,
      billingCycleAnchor: anchorDate,
      billingAnchorAt: state.billingAnchorAt,
      currentPeriodStart: state.currentPeriodStart,
      currentPeriodEnd: state.currentPeriodEnd,
    },
    breakdown,
  ).catch(() => null);

  let dailyPromptsUsed: number | null = null;
  if (typeof plan.dailyPromptLimit === "number" && plan.dailyPromptLimit > 0) {
    try {
      const [{ and, eq, gte, sql }, { usageEvents }, { db }] =
        await Promise.all([
          import("drizzle-orm"),
          import("@/lib/db/schema"),
          import("@/lib/db/client"),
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
      userId: session.user.id,
      plan: state.plan,
      isAdmin,
      planName: plan.name,
      creditBalanceCents: state.creditBalanceCents,
      creditGrantCents: plan.creditGrantCents,
      planCreditCents: breakdown.planCreditCents,
      planExpiresAt: breakdown.planExpiresAt,
      freeCreditCents: breakdown.freeCreditCents,
      giftedCreditCents: breakdown.giftedCreditCents,
      topUpBalanceCents: breakdown.purchasedCreditCents,
      freeExpiresAt: breakdown.freeExpiresAt,
      giftedExpiresAt: breakdown.giftedExpiresAt,
      topUpExpiresAt: null,
      billingCycleAnchor: anchorDate?.toISOString() ?? null,
      currentPeriodStart: resolvedPeriod?.periodStart.toISOString() ?? null,
      currentPeriodEnd: resolvedPeriod?.periodEnd.toISOString() ?? null,
      subscriptionStatus: state.subscriptionStatus ?? null,
      cancelAtPeriodEnd: Boolean(state.cancelAtPeriodEnd),
      autoStepDownOnOverflow: state.autoStepDownOnOverflow ?? true,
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
