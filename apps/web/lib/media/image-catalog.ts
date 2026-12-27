import type { AvailableModel } from "@/lib/models";

export const IMAGE_SIZES = ["1024x1024", "1536x1024", "1024x1536"] as const;
export type ImageSize = (typeof IMAGE_SIZES)[number];
export interface GatewayImageModel {
  id: string;
  name: string;
  provider: string;
  // Integer retail microdollars. Never infer from token rates or vendor cost.
  costMicros: number;
  sizes: ImageSize[];
  defaultSize: ImageSize;
  quality?: string;
}

export function parseGatewayImageCatalog(
  models: readonly AvailableModel[],
): GatewayImageModel[] {
  const result: GatewayImageModel[] = [];
  const seen = new Set<string>();
  const duplicateIds = new Set<string>();
  for (const m of models) {
    if (seen.has(m.id)) duplicateIds.add(m.id);
    seen.add(m.id);
    const price = m.cost?.image;
    const micros =
      typeof price === "number" ? Math.round(price * 1_000_000) : 0;
    const sizes = m.image_sizes;
    if (
      m.modelType !== "image" ||
      m.protocols?.length !== 1 ||
      m.protocols[0] !== "openai-images" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(m.id) ||
      typeof price !== "number" ||
      !Number.isFinite(price) ||
      price <= 0 ||
      micros <= 0 ||
      price > 100 ||
      Math.abs(price * 1_000_000 - micros) > 0.000001 ||
      !sizes?.length ||
      !sizes.every((size) =>
        (IMAGE_SIZES as readonly string[]).includes(size),
      ) ||
      new Set(sizes).size !== sizes.length ||
      !m.image_default_size ||
      !sizes.includes(m.image_default_size) ||
      (m.image_quality !== undefined &&
        !/^[A-Za-z0-9_-]{1,32}$/.test(m.image_quality))
    )
      continue;
    result.push({
      id: m.id,
      name: m.name,
      provider: m.owned_by ?? "Gateway",
      costMicros: micros,
      sizes: sizes as ImageSize[],
      defaultSize: m.image_default_size as ImageSize,
      ...(m.image_quality ? { quality: m.image_quality } : {}),
    });
  }
  // An ambiguous id must not silently pick one of two prices.
  return result.filter((model) => !duplicateIds.has(model.id));
}

/** Distinct from the legacy direct provider, this feature may only be
 * enabled after cross-producer credit reservation is verified. */
export function isGatewayImageMigrationRequested(): boolean {
  return process.env.ENTRY_GATEWAY_IMAGE_GENERATION_ENABLED === "true";
}

export function isGatewayImageGenerationEnabled(): boolean {
  // Do not change to true until main, subagent and all tool/debit producers
  // participate in the same owner-scoped reservation authority. An env var
  // alone must not enable a known cross-producer spending race.
  const sharedReservationAuthorityVerified = false;
  return (
    sharedReservationAuthorityVerified && isGatewayImageMigrationRequested()
  );
}
