import {
  ACTIVE_PLAN_IDS,
  PLAN_CATALOG,
  type PlanId,
} from "@/lib/billing/plans";

export type PaidPricingPlanId = Exclude<
  PlanId,
  "free" | "plus" | "entry" | "pro" | "max"
>;
export type PricingCurrency = "USD" | "NGN";

export interface PricingSubscribeIntent {
  planId: PaidPricingPlanId | null;
  currency: PricingCurrency | null;
  cadence: "weekly" | "monthly" | null;
}

export function isPaidPricingPlanId(
  value: unknown,
): value is PaidPricingPlanId {
  return (
    typeof value === "string" &&
    value !== "free" &&
    ACTIVE_PLAN_IDS.some((id) => id === value)
  );
}

/** This is only a navigation intent. Returning from login never starts payment. */
export function buildPricingLoginRedirectUrl(
  planId: string,
  currency: PricingCurrency,
): string {
  const params = new URLSearchParams();
  if (isPaidPricingPlanId(planId)) {
    params.set("subscribe", planId);
    params.set("currency", currency);
  }
  const query = params.toString();
  return `/login?next=${encodeURIComponent(query ? `/pricing?${query}` : "/pricing")}`;
}

export function parsePricingSubscribeIntent(
  search: string,
): PricingSubscribeIntent {
  const params = new URLSearchParams(search);
  const rawPlan = params.get("subscribe");
  const rawCurrency = params.get("currency");
  const planId = isPaidPricingPlanId(rawPlan) ? rawPlan : null;
  const currency =
    planId && (rawCurrency === "USD" || rawCurrency === "NGN")
      ? rawCurrency
      : null;
  const cadence =
    planId && PLAN_CATALOG[planId].cadence === "weekly"
      ? "weekly"
      : planId
        ? "monthly"
        : null;
  return { planId, currency, cadence };
}

/** A failed billing probe is not equivalent to a known signed-out visitor. */
export function classifyBillingAuthResponse(
  status: number,
): "signed-out" | "authenticated" | "unavailable" {
  if (status === 401) return "signed-out";
  return status >= 200 && status < 300 ? "authenticated" : "unavailable";
}
