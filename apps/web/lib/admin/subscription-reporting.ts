import { getPlanDefinition, type PlanTierGroup } from "../billing/plans.ts";

export type SubscriberPlanFilter = "all" | PlanTierGroup;

export const SUBSCRIBER_PLAN_FILTERS = [
  { value: "all", label: "All" },
  { value: "free", label: "Free" },
  { value: "sprint", label: "Sprint" },
  { value: "builder", label: "Builder" },
  { value: "scale", label: "Scale" },
] as const satisfies readonly { value: SubscriberPlanFilter; label: string }[];

/** Filter the displayed entitlement, independent of its cadence or legacy
 * identifier. The server already projects expired non-admin paid passes to
 * Free; filtering must not reconstruct a previous subscription from history. */
export function matchesSubscriberPlanFilter(
  planId: string,
  filter: SubscriberPlanFilter,
): boolean {
  return filter === "all" || getPlanDefinition(planId).tier === filter;
}

/**
 * A pass/legacy subscription period is independent of a scheduled payment.
 * Never fall back to billingCycleAnchor or the current deployment's payment mode:
 * neither proves an account's next charge or even its explicit period end.
 */
export function recordedPeriodEndAt(
  value: Date | string | null | undefined,
): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
