import "server-only";
import { isUserAdmin } from "@/lib/db/users";
import { getUserBillingState } from "@/lib/billing/credit-ledger";
import { getFreeTierGateStatus } from "@/lib/db/platform-settings";
import { getPlanDefinition, shouldAutoRevertToFree } from "@/lib/billing/plans";
import {
  isGatewayImageGenerationEnabled,
  type GatewayImageModel,
} from "./image-catalog";
import { fetchEligibleImageModels } from "./image-catalog-server";
import {
  evaluateImageModelAccess,
  type ImageModelAccess,
} from "./image-model-policy";
import {
  readImageModelPolicy,
  readPreferredImageModelId,
} from "./image-model-policy-store";

export interface UserImageModelSettings extends ImageModelAccess {
  runtimeEnabled: boolean;
  catalogAvailable: boolean;
}

export async function resolveUserImageModelSettings(
  userId: string,
): Promise<UserImageModelSettings> {
  const [snapshot, preferred, isAdmin, billing, models, freeGate] =
    await Promise.all([
      readImageModelPolicy(),
      readPreferredImageModelId(userId),
      isUserAdmin(userId),
      // Read without an expiry write. The real plan expiry predicate still
      // removes expired entitlements immediately from this catalog response.
      getUserBillingState(userId, { skipAutoRevert: true }),
      fetchEligibleImageModels().catch(() => null),
      getFreeTierGateStatus(),
    ]);
  if (!billing) throw new Error("Image account unavailable.");
  const plan = getPlanDefinition(
    !isAdmin &&
      billing &&
      shouldAutoRevertToFree(billing.plan, billing.billingCycleAnchor)
      ? "free"
      : billing?.plan,
  );
  const access = evaluateImageModelAccess({
    policy: snapshot.policy,
    catalog: models ?? [],
    preferredModelId: preferred,
    isAdmin,
    planId: plan.id,
    freeCapacityEnabled: freeGate.enabled,
  });
  return {
    ...access,
    runtimeEnabled: isGatewayImageGenerationEnabled(),
    catalogAvailable: models !== null,
  };
}

/** Runtime never resolves a client-supplied model ID or trusts persisted
 * preference eligibility. Reevaluate current plan, policy and catalog. */
export async function resolveUserGatewayImageModel(
  userId: string,
): Promise<GatewayImageModel | null> {
  const settings = await resolveUserImageModelSettings(userId);
  if (
    !settings.runtimeEnabled ||
    !settings.catalogAvailable ||
    !settings.resolvedModelId
  )
    return null;
  return (
    settings.eligibleModels.find(
      (model) => model.id === settings.resolvedModelId,
    ) ?? null
  );
}
