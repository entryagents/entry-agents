import type { Metadata } from "next";
import { ACTIVE_PLAN_IDS, PLAN_CATALOG } from "@/lib/billing/plans";
import { getActiveDealsSummaryForPlan } from "@/lib/billing/model-deals";
import { getModelDealsConfig } from "@/lib/billing/model-deals-store";
import { getSandboxPlanPolicy } from "@/lib/billing/sandbox-limits";
import { getIncludedSandboxSecondsForPlan } from "@/lib/billing/sandbox-metering";
import { getSandboxPolicyConfig } from "@/lib/billing/sandbox-policy-store";
import { SITE_URL } from "@/lib/site";
import { PlansCatalog, type PlanRow } from "./plans-catalog";

export const metadata: Metadata = {
  title: "Pricing",
  description:
    "Entry plans — Free ($0), Sprint ($1.50/wk or $4/mo), Builder ($3.50/wk or $10/mo), and Scale ($8/wk or $25/mo) with included cloud Linux workspaces and never-expiring Extra Credits.",
  alternates: {
    canonical: "/pricing",
  },
  openGraph: {
    url: "/pricing",
    title: "Entry Agents pricing — Weekly and Monthly coding agent plans",
    description:
      "Free ($0), Sprint ($1.50/wk or $4/mo), Builder ($3.50/wk or $10/mo), and Scale ($8/wk or $25/mo) with Flash credit stretch and included Linux VM hours.",
  },
  twitter: {
    title: "Entry Agents pricing — Weekly and Monthly coding agent plans",
    description:
      "Free ($0), Sprint ($1.50/wk or $4/mo), Builder ($3.50/wk or $10/mo), and Scale ($8/wk or $25/mo) with Flash credit stretch and included Linux VM hours.",
  },
};

export const dynamic = "force-dynamic";

async function getInitialPlans(): Promise<PlanRow[]> {
  const [dealsConfig, sandboxPolicyConfig] = await Promise.all([
    getModelDealsConfig(),
    getSandboxPolicyConfig(),
  ]);
  return ACTIVE_PLAN_IDS.map((id) => {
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
      creditGrantCents: plan.creditGrantCents,
      modelAccess: plan.modelAccess,
      dailyPromptLimit: plan.dailyPromptLimit ?? null,
      backgroundRunLabel: plan.backgroundRunLabel,
      maxConcurrentVms: plan.maxConcurrentVms,
      maxConcurrentVcpus: plan.maxConcurrentVcpus,
      sandboxHoursCap: includedHours,
      snapshotRetentionDays: plan.snapshotRetentionDays,
      heavyVmAllowed: sandboxPolicy.heavyVmAllowed,
      overflowAllowed: sandboxPolicy.overflowAllowed,
      deals: getActiveDealsSummaryForPlan(plan.id, dealsConfig),
    };
  });
}

export default async function PricingPage() {
  const initialPlans = await getInitialPlans();

  const offersJsonLd = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "Entry Agents",
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Web",
    url: `${SITE_URL}/pricing`,
    offers: initialPlans.map((plan) => ({
      "@type": "Offer",
      name: `Entry ${plan.name}${plan.cadence === "weekly" ? " Weekly" : plan.cadence === "monthly" ? " Monthly" : ""}`,
      price: (plan.priceUsdCents / 100).toFixed(2),
      priceCurrency: "USD",
      availability: "https://schema.org/InStock",
      url: `${SITE_URL}/pricing`,
      description: `${plan.name} plan with $${(plan.creditGrantCents / 100).toFixed(2)} base credit, ${plan.backgroundRunLabel} background runs, and ${plan.sandboxHoursCap} active sandbox hours.`,
    })),
  };

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(offersJsonLd) }}
      />
      <PlansCatalog initialPlans={initialPlans} />
    </>
  );
}
