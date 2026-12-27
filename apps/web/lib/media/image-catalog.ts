import type { AvailableModel } from "@/lib/models";

export type ImageSize = string;

/** Mirrors the gateway's explicit bounded dimension contract. */
export function imageDimensions(size: string): [number, number] | null {
  if (!/^[1-9][0-9]{0,3}x[1-9][0-9]{0,3}$/.test(size)) return null;
  const [width, height] = size.split("x").map(Number);
  return width !== undefined &&
    height !== undefined &&
    width <= 4096 &&
    height <= 4096 &&
    width * height <= 16 * 1024 * 1024
    ? [width, height]
    : null;
}
export interface ImageTariff {
  size: ImageSize;
  quality: string;
  costMicros: number;
}
export interface GatewayImageModel {
  id: string;
  name: string;
  provider: string;
  // Exact default pair tariff in retail microdollars. For a matrix, each
  // selected pair must be separately looked up; this is not its floor.
  costMicros: number;
  sizes: ImageSize[];
  defaultSize: ImageSize;
  quality?: string;
  tariffs?: ImageTariff[];
  quoteVersion?: string;
}
// Wire contract shared with gateway image-routes.js. New provider qualities
// require a deliberate update to both catalogs.
const QUALITY = new Set([
  "low",
  "medium",
  "high",
  "standard",
  "hd",
  "xhigh",
  "max",
]);
export function isImageQuality(value: unknown): value is string {
  return typeof value === "string" && QUALITY.has(value);
}
function exactPriceMicros(price: unknown): number | null {
  if (
    typeof price !== "number" ||
    !Number.isFinite(price) ||
    price <= 0 ||
    price > 100
  )
    return null;
  const micros = Math.round(price * 1_000_000);
  return micros > 0 && micros / 1_000_000 === price ? micros : null;
}

/** Matrix metadata is an all-or-nothing contract. Never downgrade an
 * invalid/stale matrix entry to an apparently cheap fixed tariff. */
function parseMatrix(
  m: AvailableModel,
  sizes: ImageSize[],
  defaultSize: ImageSize,
  defaultMicros: number,
): { tariffs: ImageTariff[]; quoteVersion: string; quality: string } | null {
  const rows = m.image_tariffs;
  const qualities = m.image_qualities;
  const defaultQuality = m.image_default_quality;
  const version = m.image_quote_version;
  if (
    !Array.isArray(rows) ||
    !rows.length ||
    rows.length > 144 ||
    !Array.isArray(qualities) ||
    !qualities.length ||
    qualities.length > 12 ||
    !qualities.every(isImageQuality) ||
    new Set(qualities).size !== qualities.length ||
    !isImageQuality(defaultQuality) ||
    !qualities.includes(defaultQuality) ||
    typeof version !== "string" ||
    !/^([a-f0-9]{64})$/.test(version) ||
    m.image_quality !== undefined
  )
    return null;
  const seen = new Set<string>();
  const tariffs: ImageTariff[] = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") return null;
    const { size, quality, cost_usd } = raw as Record<string, unknown>;
    const costMicros = exactPriceMicros(cost_usd);
    if (
      typeof size !== "string" ||
      !sizes.includes(size) ||
      !isImageQuality(quality) ||
      !qualities.includes(quality) ||
      costMicros === null
    )
      return null;
    const key = JSON.stringify([size, quality]);
    if (seen.has(key)) return null;
    seen.add(key);
    tariffs.push({ size, quality, costMicros });
  }
  if (
    sizes.some((size) => !tariffs.some((row) => row.size === size)) ||
    qualities.some(
      (quality) => !tariffs.some((row) => row.quality === quality),
    ) ||
    !tariffs.some(
      (row) =>
        row.size === defaultSize &&
        row.quality === defaultQuality &&
        row.costMicros === defaultMicros,
    )
  )
    return null;
  return { tariffs, quoteVersion: version, quality: defaultQuality };
}

export function formatImageRetailRange(model: GatewayImageModel): string {
  const prices = model.tariffs?.map((row) => row.costMicros) ?? [
    model.costMicros,
  ];
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  return min === max
    ? `$${min / 1_000_000}`
    : `$${min / 1_000_000}–$${max / 1_000_000}`;
}

export interface GatewayImageQuote extends ImageTariff {
  quoteVersion?: string;
}
export interface FixedImageQuote {
  size: ImageSize;
  quality?: string;
  costMicros: number;
  quoteVersion?: undefined;
}
export type SelectedImageQuote = GatewayImageQuote | FixedImageQuote;

export function quoteImagePair(
  model: GatewayImageModel,
  size: ImageSize,
  quality?: string,
): SelectedImageQuote | null {
  if (!model.sizes.includes(size)) return null;
  if (model.tariffs) {
    if (!model.quoteVersion || !model.quality) return null;
    const row = model.tariffs.find(
      (row) => row.size === size && row.quality === (quality ?? model.quality),
    );
    return row ? { ...row, quoteVersion: model.quoteVersion } : null;
  }
  // Legacy fixed route only supports its pinned quality; unspecified
  // provider defaults do not authorize an invented explicit quality.
  if (quality !== undefined && quality !== model.quality) return null;
  return {
    size,
    costMicros: model.costMicros,
    ...(model.quality ? { quality: model.quality } : {}),
  };
}

export function minImageTariffMicros(model: GatewayImageModel): number {
  return model.tariffs
    ? Math.min(...model.tariffs.map((row) => row.costMicros))
    : model.costMicros;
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
    const micros = exactPriceMicros(m.cost?.image);
    const sizes = m.image_sizes;
    if (
      m.modelType !== "image" ||
      m.protocols?.length !== 1 ||
      m.protocols[0] !== "openai-images" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(m.id) ||
      micros === null ||
      !sizes?.length ||
      sizes.length > 12 ||
      !sizes.every((size) => imageDimensions(size) !== null) ||
      new Set(sizes).size !== sizes.length ||
      !m.image_default_size ||
      !sizes.includes(m.image_default_size) ||
      (m.image_quality !== undefined && !isImageQuality(m.image_quality))
    )
      continue;
    const matrixPresent =
      m.image_tariffs !== undefined ||
      m.image_qualities !== undefined ||
      m.image_default_quality !== undefined ||
      m.image_quote_version !== undefined;
    const matrix = matrixPresent
      ? parseMatrix(m, sizes, m.image_default_size, micros)
      : null;
    if (matrixPresent && !matrix) continue;
    result.push({
      id: m.id,
      name: m.name,
      provider: m.owned_by ?? "Gateway",
      costMicros: micros,
      sizes: sizes as ImageSize[],
      defaultSize: m.image_default_size as ImageSize,
      ...(matrix ?? (m.image_quality ? { quality: m.image_quality } : {})),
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
