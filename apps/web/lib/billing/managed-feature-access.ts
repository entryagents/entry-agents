import { getPlanDefinition, shouldAutoRevertToFree } from "./plans";

export type ManagedFeature = "automations" | "prReviews";
export function managedFeatureForSessionKind(
  kind: string | null | undefined,
): ManagedFeature | null {
  return kind === "automation"
    ? "automations"
    : kind === "pr_review"
      ? "prReviews"
      : null;
}
export type ManagedAccessCode = "PLAN_UPGRADE_REQUIRED" | "BILLING_UNAVAILABLE";
export type ManagedFeatureAccess =
  | { allowed: true }
  | { allowed: false; code: ManagedAccessCode; reason: string };

export function evaluateManagedFeatureAccess(input: {
  feature: ManagedFeature;
  plan: string | null | undefined;
  billingCycleAnchor?: Date | string | null;
  isAdmin?: boolean;
  nowMs?: number;
}): ManagedFeatureAccess {
  if (input.isAdmin) return { allowed: true };
  const plan = getPlanDefinition(input.plan);
  if (
    plan.managedFeatures[input.feature] &&
    !shouldAutoRevertToFree(plan.id, input.billingCycleAnchor, input.nowMs)
  ) {
    return { allowed: true };
  }
  const label = input.feature === "automations" ? "Automations" : "PR reviews";
  return {
    allowed: false,
    code: "PLAN_UPGRADE_REQUIRED",
    reason: `${label} require an active paid plan (Sprint or higher). Your existing chats and history remain accessible.`,
  };
}

export function managedFeatureDeniedResponse(
  access: Extract<ManagedFeatureAccess, { allowed: false }>,
): Response {
  return Response.json(
    { error: access.reason, code: access.code },
    { status: access.code === "PLAN_UPGRADE_REQUIRED" ? 403 : 503 },
  );
}
