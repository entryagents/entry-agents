import type { Metadata } from "next";
import { PLAN_CATALOG, PLAN_IDS } from "@/lib/billing/plans";
import { SITE_URL } from "@/lib/site";
import { PlansCatalog, type PlanRow } from "./plans-catalog";

export const metadata: Metadata = {
  title: "Pricing",
  description:
    "Entry plans — Free ($0), Plus ($3/mo with $6 credit), and Builder ($10/mo with $28 credit). Credit-based usage with zero token markup.",
  alternates: {
    canonical: "/pricing",
  },
  openGraph: {
    url: "/pricing",
    title: "Entry Agents pricing — credit-based AI coding agent plans",
    description:
      "Free ($0), Plus ($3/mo with $6 credit), and Builder ($10/mo with $28 credit). Credit-based usage with zero token markup.",
  },
  twitter: {
    title: "Entry Agents pricing — credit-based AI coding agent plans",
    description:
      "Free ($0), Plus ($3/mo with $6 credit), and Builder ($10/mo with $28 credit). Credit-based usage with zero token markup.",
  },
};

export const dynamic = "force-dynamic";

const ACTIVE_PLAN_IDS = new Set(["free", "plus", "entry"]);

function getInitialPlans(): PlanRow[] {
  return PLAN_IDS.filter((id) => ACTIVE_PLAN_IDS.has(id)).map((id) => {
    const plan = PLAN_CATALOG[id];
    return {
      id: plan.id,
      name: plan.name,
      priceUsdCents: plan.priceUsdCents,
      creditGrantCents: plan.creditGrantCents,
      modelAccess: plan.modelAccess,
    };
  });
}

export default function PricingPage() {
  const initialPlans = getInitialPlans();

  const offersJsonLd = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "Entry Agents",
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Web",
    url: `${SITE_URL}/pricing`,
    offers: initialPlans.map((plan) => ({
      "@type": "Offer",
      name: `Entry ${plan.name}`,
      price: (plan.priceUsdCents / 100).toFixed(2),
      priceCurrency: "USD",
      availability: "https://schema.org/InStock",
      url: `${SITE_URL}/pricing`,
      description:
        plan.id === "free"
          ? "Free tier with $1.00 starter credit, up to 2 concurrent chats, and a shared 1 vCPU cloud sandbox."
          : plan.id === "plus"
            ? "$3/mo with $6.00 monthly credit, up to 4 concurrent chats, all models, and a shared 1 vCPU cloud sandbox."
            : "$10/mo with $28.00 monthly credit, up to 10 concurrent chats, all models, and up to 3 dedicated 2 vCPU sandboxes with 14-day snapshots.",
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
