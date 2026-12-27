"use server";

import { isUserAdmin } from "@/lib/db/users";
import { getServerSession } from "@/lib/session/get-server-session";
import {
  getDefaultImageModelId,
  setDefaultImageModelId,
} from "@/lib/db/platform-settings";
import { fetchEligibleImageModels } from "@/lib/media/image-catalog-server";
import {
  isGatewayImageGenerationEnabled,
  type GatewayImageModel,
} from "@/lib/media/image-catalog";

async function requireAdmin(): Promise<string> {
  const session = await getServerSession();
  const id = session?.user?.id;
  if (!id || !(await isUserAdmin(id))) throw new Error("Forbidden");
  return id;
}

export async function getAdminImageModelSettings(): Promise<{
  modelId: string | null;
  enabled: boolean;
  models: GatewayImageModel[];
  catalogAvailable: boolean;
}> {
  await requireAdmin();
  const [modelId, models] = await Promise.all([
    getDefaultImageModelId(),
    fetchEligibleImageModels().catch(() => null),
  ]);
  return {
    modelId,
    enabled: isGatewayImageGenerationEnabled(),
    models: models ?? [],
    catalogAvailable: models !== null,
  };
}

export async function setAdminImageModel(
  modelId: string | null,
): Promise<void> {
  const adminId = await requireAdmin();
  if (modelId !== null) {
    const eligible = await fetchEligibleImageModels().catch(() => {
      throw new Error("Image model catalog is unavailable. Try again later.");
    });
    if (!eligible.some((model) => model.id === modelId)) {
      throw new Error(
        "Select an available image model with a verified per-image price.",
      );
    }
  }
  await setDefaultImageModelId(modelId, adminId);
}
