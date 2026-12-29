/** A subscription status webhook is not a paid collection. It may update the
 * display status of the exact already-fulfilled pass, never entitlement,
 * cycle boundaries, subscription identity, or grants. */
export function currentSubscriptionStatusPatch(input: {
  current: {
    plan: string | null;
    billingSubscriptionCode: string | null;
    billingCycleAnchor: Date | null;
    currentPeriodEnd: Date | null;
  };
  subscriptionId: string;
  periodStart?: string | null;
  periodEnd?: string | null;
  status?: string | null;
  cancelAtPeriodEnd?: boolean | null;
}): { subscriptionStatus?: string; cancelAtPeriodEnd?: boolean } | null {
  const { current } = input;
  if (
    !current.plan ||
    current.plan === "free" ||
    !input.subscriptionId ||
    current.billingSubscriptionCode !== input.subscriptionId ||
    !current.billingCycleAnchor
  )
    return null;

  // Null/omitted timestamps convey no authority over a paid period.
  if (input.periodStart == null && input.periodEnd == null) return null;
  if (
    input.periodStart != null &&
    new Date(input.periodStart).getTime() !==
      current.billingCycleAnchor.getTime()
  )
    return null;
  if (
    input.periodEnd != null &&
    (!current.currentPeriodEnd ||
      new Date(input.periodEnd).getTime() !==
        current.currentPeriodEnd.getTime())
  )
    return null;

  const status = input.status?.toLowerCase();
  const patch: { subscriptionStatus?: string; cancelAtPeriodEnd?: boolean } =
    {};
  if (status && ["active", "trialing", "past_due", "unpaid"].includes(status))
    patch.subscriptionStatus = status;
  if (typeof input.cancelAtPeriodEnd === "boolean")
    patch.cancelAtPeriodEnd = input.cancelAtPeriodEnd;
  return Object.keys(patch).length ? patch : null;
}
