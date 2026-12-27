import { z } from "zod";
import { getPlanDefinition, type PlanTierGroup } from "@/lib/billing/plans";
import type { GatewayImageModel } from "./image-catalog";

import { IMAGE_TIERS } from "./image-plan-tiers";
export { IMAGE_TIERS, IMAGE_TIER_LABELS } from "./image-plan-tiers";
const modelId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/);
const allowlist = z
  .array(modelId)
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length, {
    message: "Duplicate model",
  });
const tierSchema = z
  .object({
    enabled: z.boolean(),
    allowedModelIds: allowlist,
    defaultModelId: modelId.nullable(),
  })
  .strict()
  .refine(
    (tier) =>
      tier.defaultModelId === null ||
      tier.allowedModelIds.includes(tier.defaultModelId),
    { message: "Tier default must be allowed" },
  );
export const imageModelPolicySchema = z
  .object({
    version: z.literal(1),
    enabled: z.boolean(),
    defaultModelId: modelId.nullable(),
    enabledModelIds: allowlist,
    tiers: z
      .object({
        free: tierSchema,
        sprint: tierSchema,
        builder: tierSchema,
        scale: tierSchema,
      })
      .strict(),
  })
  .strict()
  .superRefine((policy, ctx) => {
    const enabled = new Set(policy.enabledModelIds);
    if (policy.defaultModelId && !enabled.has(policy.defaultModelId))
      ctx.addIssue({
        code: "custom",
        message: "Gateway default must be enabled",
        path: ["defaultModelId"],
      });
    for (const tier of IMAGE_TIERS)
      if (policy.tiers[tier].allowedModelIds.some((id) => !enabled.has(id)))
        ctx.addIssue({
          code: "custom",
          message: "Tier includes a globally disabled model",
          path: ["tiers", tier, "allowedModelIds"],
        });
  });
export type ImageModelPolicy = z.infer<typeof imageModelPolicySchema>;

function disabledTier(): ImageModelPolicy["tiers"][PlanTierGroup] {
  return { enabled: false, allowedModelIds: [], defaultModelId: null };
}
export function safeImageModelPolicy(
  legacyDefault: string | null = null,
): ImageModelPolicy {
  return {
    version: 1,
    enabled: false,
    defaultModelId: modelId.safeParse(legacyDefault).success
      ? legacyDefault
      : null,
    enabledModelIds:
      legacyDefault && modelId.safeParse(legacyDefault).success
        ? [legacyDefault]
        : [],
    tiers: {
      free: disabledTier(),
      sprint: disabledTier(),
      builder: disabledTier(),
      scale: disabledTier(),
    },
  };
}

/** Invalid persisted config denies access rather than inheriting an unsafe
 * broad policy. An old global default is preserved only as config data. */
export function parseImageModelPolicy(value: unknown): ImageModelPolicy {
  const parsed = imageModelPolicySchema.safeParse(value);
  return parsed.success ? parsed.data : safeImageModelPolicy();
}

export type ImageSelectionState =
  | "selected"
  | "default"
  | "unavailable"
  | "unset";
export interface ImageModelAccess {
  tier: PlanTierGroup;
  configured: boolean;
  eligibleModels: GatewayImageModel[];
  defaultModelId: string | null;
  preferredModelId: string | null;
  resolvedModelId: string | null;
  selection: ImageSelectionState;
  reason:
    | "platform-disabled"
    | "tier-disabled"
    | "free-capacity"
    | "no-models"
    | null;
}

export function evaluateImageModelAccess(input: {
  planId: string | null | undefined;
  isAdmin: boolean;
  policy: ImageModelPolicy;
  catalog: readonly GatewayImageModel[];
  preferredModelId: string | null;
  freeCapacityEnabled: boolean;
}): ImageModelAccess {
  // PLAN_CATALOG is the product authority; no invented tiers/cadence or
  // upgrade inheritance. Unknown values resolve conservatively to Free.
  const tier = getPlanDefinition(input.planId).tier;
  const group = input.policy.tiers[tier];
  const preference = input.preferredModelId;
  const base: Omit<ImageModelAccess, "configured" | "reason"> = {
    tier,
    preferredModelId: preference,
    defaultModelId: null,
    resolvedModelId: null,
    eligibleModels: [],
    selection: preference ? "unavailable" : "unset",
  };
  if (!input.policy.enabled)
    return { ...base, configured: false, reason: "platform-disabled" };
  if (!input.isAdmin && !group.enabled)
    return { ...base, configured: false, reason: "tier-disabled" };
  if (!input.isAdmin && tier === "free" && !input.freeCapacityEnabled)
    return { ...base, configured: false, reason: "free-capacity" };
  const allowed = new Set(group.allowedModelIds);
  // Admin eligibility is still subject to the global switch and the valid
  // gateway catalog; runtime verifies the authoritative DB role again.
  const globallyEnabled = new Set(input.policy.enabledModelIds);
  const eligible = input.catalog.filter(
    (model) =>
      globallyEnabled.has(model.id) && (input.isAdmin || allowed.has(model.id)),
  );
  const ids = new Set(eligible.map((model) => model.id));
  const configuredDefault = input.isAdmin
    ? input.policy.defaultModelId
    : (group.defaultModelId ?? input.policy.defaultModelId);
  const defaultModelId =
    configuredDefault && ids.has(configuredDefault) ? configuredDefault : null;
  // Do not silently switch to any different paid model when an explicit
  // saved preference is withdrawn. Inheritance occurs only with null.
  const resolvedModelId = preference
    ? ids.has(preference)
      ? preference
      : null
    : defaultModelId;
  return {
    tier,
    configured: true,
    eligibleModels: eligible,
    defaultModelId,
    preferredModelId: preference,
    resolvedModelId,
    selection: preference
      ? resolvedModelId
        ? "selected"
        : "unavailable"
      : defaultModelId
        ? "default"
        : "unset",
    reason: eligible.length ? null : "no-models",
  };
}

/** Only newly admitted ids or enabling switches require a live catalog.
 * A restrictive change and clearing stale defaults remains possible during
 * provider outage. Existing stale IDs are never runtime eligible. */
export function imagePolicyExpandsAccess(
  previous: ImageModelPolicy,
  next: ImageModelPolicy,
): boolean {
  if (!previous.enabled && next.enabled) return true;
  if (next.enabledModelIds.some((id) => !previous.enabledModelIds.includes(id)))
    return true;
  if (
    next.defaultModelId !== null &&
    next.defaultModelId !== previous.defaultModelId
  )
    return true;
  return IMAGE_TIERS.some((tier) => {
    const before = previous.tiers[tier];
    const after = next.tiers[tier];
    return (
      (!before.enabled && after.enabled) ||
      after.allowedModelIds.some(
        (id) => !before.allowedModelIds.includes(id),
      ) ||
      (after.defaultModelId !== null &&
        after.defaultModelId !== before.defaultModelId)
    );
  });
}

export function imagePolicyNewModelIds(
  previous: ImageModelPolicy,
  next: ImageModelPolicy,
): string[] {
  const ids = new Set<string>(
    next.enabledModelIds.filter((id) => !previous.enabledModelIds.includes(id)),
  );
  if (
    next.defaultModelId !== null &&
    next.defaultModelId !== previous.defaultModelId
  )
    ids.add(next.defaultModelId);
  for (const tier of IMAGE_TIERS) {
    for (const id of next.tiers[tier].allowedModelIds)
      if (!previous.tiers[tier].allowedModelIds.includes(id)) ids.add(id);
    const defaultId = next.tiers[tier].defaultModelId;
    if (defaultId && defaultId !== previous.tiers[tier].defaultModelId)
      ids.add(defaultId);
  }
  return [...ids];
}
