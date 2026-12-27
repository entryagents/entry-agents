import type { Metadata } from "next";
import { headers } from "next/headers";
import {
  ACTIVE_PLAN_IDS,
  PLAN_CATALOG,
  resolvePlanNairaPrice,
} from "@/lib/billing/plans";
import { getActiveDealsSummaryForPlan } from "@/lib/billing/model-deals";
import { getModelDealsConfig } from "@/lib/billing/model-deals-store";
import { getSandboxPlanPolicy } from "@/lib/billing/sandbox-limits";
import { getIncludedSandboxSecondsForPlan } from "@/lib/billing/sandbox-metering";
import { getSandboxPolicyConfig } from "@/lib/billing/sandbox-policy-store";
import { SITE_URL } from "@/lib/site";
import {
  PlansCatalog,
  type PlanRow,
  type OverflowRates,
} from "./plans-catalog";

export const metadata: Metadata = {
  title: "Pricing",
  description:
    "Entry one-time passes — Free ($0), Sprint ($1.50/7d or $4/month), Builder ($3.50/7d or $10/month), and Scale ($8/7d or $25/month) with included cloud Linux workspaces and never-expiring Extra Credits.",
  alternates: {
    canonical: "/pricing",
  },
  openGraph: {
    url: "/pricing",
    title: "Entry Agents pricing — Weekly and Monthly coding agent passes",
    description:
      "Free ($0), Sprint ($1.50/7d or $4/month), Builder ($3.50/7d or $10/month), and Scale ($8/7d or $25/month) with Flash credit stretch and included Linux VM hours.",
  },
  twitter: {
    title: "Entry Agents pricing — Weekly and Monthly coding agent passes",
    description:
      "Free ($0), Sprint ($1.50/7d or $4/month), Builder ($3.50/7d or $10/month), and Scale ($8/7d or $25/month) with Flash credit stretch and included Linux VM hours.",
  },
};

export const dynamic = "force-dynamic";

async function getInitialPlans(): Promise<{
  plans: PlanRow[];
  overflowRates: OverflowRates;
  modelDealPolicyKnown: boolean;
}> {
  const [dealsConfig, sandboxPolicyConfig] = await Promise.all([
    getModelDealsConfig().catch(() => null),
    getSandboxPolicyConfig(),
  ]);
  const plans: PlanRow[] = ACTIVE_PLAN_IDS.map((id) => {
    const plan = PLAN_CATALOG[id];
    const sandboxPolicy = getSandboxPlanPolicy(plan.id, false);
    const includedHours = Number(
      (
        getIncludedSandboxSecondsForPlan(plan.id, sandboxPolicyConfig) / 3600
      ).toFixed(1),
    );
    return {
      id: plan.id,
      name: plan.name,
      tier: plan.tier,
      cadence: plan.cadence,
      cycleDays: plan.cycleDays,
      priceUsdCents: plan.priceUsdCents,
      priceNgn: resolvePlanNairaPrice(plan.id, plan.priceUsdCents),
      creditGrantCents: plan.creditGrantCents,
      usageWindows: plan.usageWindows ?? null,
      modelAccess: plan.modelAccess,
      managedFeatures: plan.managedFeatures,
      dailyPromptLimit: plan.dailyPromptLimit ?? null,
      backgroundRunLabel: plan.backgroundRunLabel,
      maxConcurrentVms: plan.maxConcurrentVms,
      maxConcurrentVcpus: plan.maxConcurrentVcpus,
      sandboxHoursCap: includedHours,
      snapshotRetentionDays: plan.snapshotRetentionDays,
      heavyVmAllowed: sandboxPolicy.heavyVmAllowed,
      overflowAllowed: sandboxPolicy.overflowAllowed,
      deals: dealsConfig
        ? getActiveDealsSummaryForPlan(plan.id, dealsConfig)
        : undefined,
    };
  });
  return {
    plans,
    modelDealPolicyKnown: dealsConfig !== null,
    overflowRates: {
      standardCentsPerHour: sandboxPolicyConfig.standardOverflowCentsPerHour,
      heavyCentsPerHour: sandboxPolicyConfig.heavyOverflowCentsPerHour,
      ultraCentsPerHour: sandboxPolicyConfig.ultraOverflowCentsPerHour ?? 48,
    },
  };
}

export default async function PricingPage() {
  const [
    { plans: initialPlans, overflowRates, modelDealPolicyKnown },
    reqHeaders,
  ] = await Promise.all([getInitialPlans(), headers()]);
  const country = reqHeaders.get("x-vercel-ip-country")?.trim().toUpperCase();
  const initialCurrency: "NGN" | "USD" = country === "NG" ? "NGN" : "USD";

  const offersJsonLd = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "Entry Agents",
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Web",
    url: `${SITE_URL}/pricing`,
    offers: initialPlans.map((plan) => ({
      "@type": "Offer",
      name: `Entry ${plan.name}${plan.cadence === "weekly" ? " 7-Day Pass" : plan.cadence === "monthly" ? " Monthly Pass" : ""}`,
      price: (plan.priceUsdCents / 100).toFixed(2),
      priceCurrency: "USD",
      availability: "https://schema.org/InStock",
      url: `${SITE_URL}/pricing`,
      description: `${plan.name} pass with $${(plan.creditGrantCents / 100).toFixed(2)} base credit, ${plan.backgroundRunLabel} background runs, and ${plan.sandboxHoursCap} active sandbox hours.`,
    })),
  };

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(offersJsonLd) }}
      />
      <PlansCatalog
        initialPlans={initialPlans}
        initialCurrency={initialCurrency}
        initialOverflowRates={overflowRates}
        initialModelDealPolicyKnown={modelDealPolicyKnown}
      />
    </>
  );
}
