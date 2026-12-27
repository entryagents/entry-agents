import "server-only";
import { fetchImageGatewayModels } from "@/lib/models-with-context";
import { isModelHardBlocked } from "@/lib/model-availability";
import { getDisabledModelIdSet } from "@/lib/db/model-overrides";
import { getDefaultImageModelId } from "@/lib/db/platform-settings";
import {
  parseGatewayImageCatalog,
  type GatewayImageModel,
} from "./image-catalog";

export async function fetchEligibleImageModels(): Promise<GatewayImageModel[]> {
  const [models, disabled] = await Promise.all([
    fetchImageGatewayModels(),
    getDisabledModelIdSet(),
  ]);
  return parseGatewayImageCatalog(models).filter(
    (model) => !disabled.has(model.id) && !isModelHardBlocked(model.id),
  );
}

export async function resolveDefaultGatewayImageModel(): Promise<GatewayImageModel | null> {
  const id = await getDefaultImageModelId();
  if (!id) return null;
  const models = await fetchEligibleImageModels();
  return models.find((model) => model.id === id) ?? null;
}
