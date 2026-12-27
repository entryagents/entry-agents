"use server";

import { isUserAdmin } from "@/lib/db/users";
import { getServerSession } from "@/lib/session/get-server-session";
import { fetchEligibleImageModels } from "@/lib/media/image-catalog-server";
import {
  isGatewayImageGenerationEnabled,
  type GatewayImageModel,
} from "@/lib/media/image-catalog";
import {
  IMAGE_TIERS,
  imageModelPolicySchema,
  imagePolicyExpandsAccess,
  imagePolicyNewModelIds,
  type ImageModelPolicy,
} from "@/lib/media/image-model-policy";
import {
  readImageModelPolicy,
  writeImageModelPolicy,
  type ImagePolicySnapshot,
} from "@/lib/media/image-model-policy-store";

async function requireAdmin(): Promise<string> {
  const session = await getServerSession();
  const id = session?.user?.id;
  if (!id || !(await isUserAdmin(id))) throw new Error("Forbidden");
  return id;
}

export async function getAdminImageModelSettings(): Promise<
  ImagePolicySnapshot & {
    runtimeEnabled: boolean;
    models: GatewayImageModel[];
    catalogAvailable: boolean;
  }
> {
  await requireAdmin();
  const [snapshot, models] = await Promise.all([
    readImageModelPolicy(),
    fetchEligibleImageModels().catch(() => null),
  ]);
  return {
    ...snapshot,
    runtimeEnabled: isGatewayImageGenerationEnabled(),
    models: models ?? [],
    catalogAvailable: models !== null,
  };
}

export async function setAdminImageModelPolicy(
  policy: ImageModelPolicy,
  revision: number,
): Promise<{ revision: number }> {
  const adminId = await requireAdmin();
  const candidate = imageModelPolicySchema.safeParse(policy);
  if (!candidate.success || !Number.isSafeInteger(revision) || revision < 0)
    throw new Error("Invalid image model policy.");
  const previous = await readImageModelPolicy();
  if (previous.revision !== revision)
    throw new Error("Image settings changed. Refresh before saving.");
  const next = candidate.data;
  if (imagePolicyExpandsAccess(previous.policy, next)) {
    const catalog = await fetchEligibleImageModels().catch(() => {
      throw new Error("Image model catalog unavailable. Try again later.");
    });
    const eligible = new Set(catalog.map((model) => model.id));
    const required = new Set(imagePolicyNewModelIds(previous.policy, next));
    if (!previous.policy.enabled && next.enabled)
      for (const id of next.enabledModelIds) required.add(id);
    for (const tier of IMAGE_TIERS) {
      if (!previous.policy.tiers[tier].enabled && next.tiers[tier].enabled)
        for (const id of next.tiers[tier].allowedModelIds) required.add(id);
    }
    if ([...required].some((id) => !eligible.has(id)))
      throw new Error(
        "Choose available image models with verified per-image prices.",
      );
  }
  const saved = await writeImageModelPolicy(next, revision, adminId);
  if (saved === null)
    throw new Error("Image settings changed. Refresh before saving.");
  return { revision: saved };
}
