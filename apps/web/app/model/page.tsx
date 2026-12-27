import { CloudBackdrop } from "@/components/cloud-backdrop";
import type { Metadata } from "next";
import { LandingFooter } from "@/components/landing/footer";
import { LandingNav } from "@/components/landing/nav";
import { fetchAllLanguageModelsWithContext } from "@/lib/models-with-context";
import {
  filterDisabledModels,
  isModelHardBlocked,
} from "@/lib/model-availability";
import { catalogAvailability, type CatalogModel } from "./catalog-display";
import { getModelDealsConfig } from "@/lib/billing/model-deals-store";
import { resolveModelDealRule } from "@/lib/billing/model-deals";
import { ACTIVE_PLAN_IDS } from "@/lib/billing/plans";
import { PricingTable } from "./pricing-table";

export const metadata: Metadata = {
  title: "Model",
  description:
    "Token pricing, context windows and availability for models in Entry.",
  alternates: {
    canonical: "/model",
  },
  openGraph: {
    url: "/model",
    title: "AI coding agent model pricing and context windows",
  },
  twitter: {
    title: "AI coding agent model pricing and context windows",
  },
};

export const dynamic = "force-dynamic";

export default async function ModelPage() {
  const [catalog, deals] = await Promise.all([
    fetchAllLanguageModelsWithContext().catch(() => null),
    getModelDealsConfig().catch(() => null),
  ]);
  const availableIds = catalog
    ? await filterDisabledModels(catalog)
        .then((available) => new Set(available.map((model) => model.id)))
        .catch(() => null)
    : null;
  const models: CatalogModel[] = (catalog ?? []).map((model) => ({
    id: model.id,
    name: model.name,
    context_window: model.context_window,
    cost: model.cost,
    ...(deals
      ? {
          creditValues: Object.fromEntries(
            ACTIVE_PLAN_IDS.map((tier) => [
              tier,
              resolveModelDealRule(model.id, tier, deals).stretchMultiplier,
            ]),
          ),
        }
      : {}),
    availability: catalogAvailability(
      model.id,
      availableIds,
      isModelHardBlocked(model.id),
    ),
  }));

  return (
    <div className="landing relative isolate min-h-dvh bg-(--l-bg) text-(--l-fg) selection:bg-(--l-fg)/20">
      <CloudBackdrop />
      <div className="relative z-10">
        <LandingNav showSignIn />

        <section className="pt-28 pb-16 sm:pt-36 md:pt-40 md:pb-24">
          <div className="mx-auto max-w-[1320px] px-4 sm:px-6 lg:px-10">
            <div className="max-w-[740px]">
              <h1 className="text-3xl font-semibold leading-[1.06] tracking-tight sm:text-5xl md:text-6xl">
                Models &amp; token pricing
              </h1>
              <p className="mt-4 text-pretty text-base leading-relaxed text-(--l-fg-2) sm:mt-5 sm:text-lg">
                Token prices are shown at the base rate or adjusted for your
                selected plan. Model credit value may differ by model; extra
                credits use the same rate. Free model token usage is separate
                from workspace costs. See{" "}
                {/* oxlint-disable-next-line nextjs/no-html-link-for-pages */}
                <a
                  href="/pricing"
                  className="underline decoration-(--l-fg-3) underline-offset-4 transition-colors hover:text-(--l-fg)"
                >
                  plans
                </a>{" "}
                for weekly and monthly pricing, credit adjustments, and included
                cloud workspaces.
              </p>
            </div>

            <div className="mt-10 md:mt-12">
              {catalog ? (
                <PricingTable
                  models={models}
                  modelDealPolicyKnown={deals !== null}
                />
              ) : (
                <p
                  role="status"
                  className="rounded-xl border border-(--l-border) bg-(--l-surface) p-6 text-(--l-fg-2)"
                >
                  The model catalog is temporarily unavailable. Refresh this
                  page to try again.
                </p>
              )}
            </div>
          </div>
        </section>
      </div>

      <LandingFooter />
    </div>
  );
}
