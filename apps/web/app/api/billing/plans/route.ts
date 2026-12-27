import {
  ACTIVE_PLAN_IDS,
  PLAN_CATALOG,
  resolvePlanNairaPrice,
} from "@/lib/billing/plans";
import { getActiveDealsSummaryForPlan } from "@/lib/billing/model-deals";
import { getModelDealsConfig } from "@/lib/billing/model-deals-store";
import {
  checkPlanRateLimit,
  getClientIp,
  methodNotAllowedResponse,
  optionsAllowedResponse,
  rateLimitExceededResponse,
} from "@/lib/api-rate-limit";

export const dynamic = "force-dynamic";

const ALLOWED_METHODS = ["GET", "HEAD", "OPTIONS"] as const;

export async function GET(req: Request) {
  const rl = checkPlanRateLimit({
    key: `plans:${getClientIp(req)}`,
    tier: "anonymous",
  });
  if (!rl.allowed) {
    return rateLimitExceededResponse(rl);
  }

  const country = req.headers.get("x-vercel-ip-country")?.trim().toUpperCase();
  const detectedCurrency: "NGN" | "USD" = country === "NG" ? "NGN" : "USD";

  const { getSandboxPolicyConfig } =
    await import("@/lib/billing/sandbox-policy-store");
  const [dealsConfig, sandboxPolicyConfig] = await Promise.all([
    getModelDealsConfig().catch(() => null),
    getSandboxPolicyConfig(),
  ]);
  if (!dealsConfig) {
    return Response.json(
      { error: "Model credit rates unavailable" },
      {
        status: 503,
        headers: { ...rl.headers, "Cache-Control": "no-store" },
      },
    );
  }
  const plans = ACTIVE_PLAN_IDS.map((id) => {
    const plan = PLAN_CATALOG[id];
    const overrideHours = sandboxPolicyConfig.includedHoursByPlan[plan.id];
    const sandboxHoursCap =
      typeof overrideHours === "number" && Number.isFinite(overrideHours)
        ? overrideHours
        : plan.sandboxHoursCap;
    return {
      id: plan.id,
      slug: plan.tier,
      name: plan.name,
      tier: plan.tier,
      cadence: plan.cadence,
      cycleDays: plan.cycleDays,
      priceUsdCents: plan.priceUsdCents,
      priceNgn: resolvePlanNairaPrice(plan.id, plan.priceUsdCents),
      creditGrantCents: plan.creditGrantCents,
      modelAccess: plan.modelAccess,
      managedFeatures: plan.managedFeatures,
      dailyPromptLimit: plan.dailyPromptLimit ?? null,
      backgroundRunLabel: plan.backgroundRunLabel,
      maxConcurrentVms: plan.maxConcurrentVms,
      maxConcurrentVcpus: plan.maxConcurrentVcpus,
      allowedSizes:
        plan.tier === "scale"
          ? (["1x4", "2x8", "4x16"] as const)
          : (["1x4"] as const),
      sandboxHoursCap,
      snapshotRetentionDays: plan.snapshotRetentionDays,
      heavyVmAllowed: plan.tier === "scale",
      overflowAllowed: plan.tier !== "free",
      usageWindows: plan.usageWindows ?? null,
      deals: getActiveDealsSummaryForPlan(plan.id, dealsConfig),
    };
  });

  return Response.json(
    {
      plans,
      detectedCurrency,
      dealsUpdatedAt: dealsConfig.updatedAt,
      overflowRates: {
        standardCentsPerHour: sandboxPolicyConfig.standardOverflowCentsPerHour,
        heavyCentsPerHour: sandboxPolicyConfig.heavyOverflowCentsPerHour,
        ultraCentsPerHour: sandboxPolicyConfig.ultraOverflowCentsPerHour ?? 48,
      },
    },
    {
      headers: {
        ...rl.headers,
        "Cache-Control": "no-store",
      },
    },
  );
}

export function OPTIONS() {
  return optionsAllowedResponse(ALLOWED_METHODS);
}

export function POST() {
  return methodNotAllowedResponse(ALLOWED_METHODS);
}
export const PUT = POST;
export const PATCH = POST;
export const DELETE = POST;
