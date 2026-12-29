import type { AvailableModel } from "@/lib/models";
import {
  parseGatewayImageCatalog,
  type GatewayImageModel,
} from "./image-catalog";

/** Debug route metadata is not a customer catalog or admission authority.
 * Project only explicitly validated retail metadata; never pass through a
 * provider URL, key/environment reference, internal budget or arbitrary field.
 */
export function parseStagedImageModels(
  payload: unknown,
): GatewayImageModel[] | null {
  if (
    !payload ||
    typeof payload !== "object" ||
    !("routes" in payload) ||
    !Array.isArray(payload.routes) ||
    payload.routes.length > 2000
  )
    return null;
  const models: AvailableModel[] = [];
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const raw of payload.routes) {
    if (!raw || typeof raw !== "object" || typeof raw.id !== "string") continue;
    if (seen.has(raw.id)) duplicates.add(raw.id);
    seen.add(raw.id);
    if (
      raw.protocol !== "openai-images" ||
      raw.source !== "configured" ||
      typeof raw.enabled !== "boolean"
    )
      continue;
    const cost = raw.cost?.image;
    if (
      typeof cost !== "number" ||
      !Array.isArray(raw.image_sizes) ||
      raw.image_sizes.length > 12 ||
      !raw.image_sizes.every((v: unknown) => typeof v === "string") ||
      typeof raw.image_default_size !== "string"
    )
      continue;
    const matrixPresent =
      raw.image_tariffs !== undefined ||
      raw.image_quote_version !== undefined ||
      raw.image_default_quality !== undefined ||
      raw.image_qualities !== undefined;
    let qualities: string[] | undefined;
    let tariffs:
      | Array<{ size: string; quality: string; cost_usd: number }>
      | undefined;
    if (matrixPresent) {
      if (!Array.isArray(raw.image_tariffs) || raw.image_tariffs.length > 144)
        continue;
      tariffs = [];
      for (const row of raw.image_tariffs) {
        if (
          !row ||
          typeof row !== "object" ||
          typeof row.size !== "string" ||
          typeof row.quality !== "string" ||
          typeof row.retail_cost_usd !== "number"
        ) {
          tariffs = undefined;
          break;
        }
        tariffs.push({
          size: row.size,
          quality: row.quality,
          cost_usd: row.retail_cost_usd,
        });
      }
      if (!tariffs) continue;
      const derivedQualities = [...new Set(tariffs.map((row) => row.quality))];
      if (raw.image_qualities !== undefined) {
        if (
          !Array.isArray(raw.image_qualities) ||
          raw.image_qualities.length !== derivedQualities.length ||
          new Set(raw.image_qualities).size !== raw.image_qualities.length ||
          !raw.image_qualities.every(
            (quality: unknown) =>
              typeof quality === "string" && derivedQualities.includes(quality),
          )
        )
          continue;
      }
      qualities = derivedQualities;
    }
    // Reuse the operational catalog's dimension, matrix, quote and exact
    // price validation, but never add these rows to that eligible catalog.
    models.push({
      id: raw.id,
      name: raw.id,
      owned_by: "Gateway",
      modelType: "image",
      protocols: ["openai-images"],
      cost: { image: cost },
      image_sizes: raw.image_sizes,
      image_default_size: raw.image_default_size,
      ...(raw.image_quality !== undefined
        ? { image_quality: raw.image_quality }
        : {}),
      ...(tariffs
        ? {
            image_tariffs: tariffs,
            image_qualities: qualities,
            image_default_quality: raw.image_default_quality,
            image_quote_version: raw.image_quote_version,
          }
        : {}),
    } as AvailableModel);
  }
  return parseGatewayImageCatalog(
    models.filter((model) => !duplicates.has(model.id)),
  );
}
