import {
  computeBilledCostUsd,
  type DealPlanTier,
} from "@/lib/billing/model-deals";
import type { AvailableModel } from "@/lib/models";

export type CatalogAvailability = "enabled" | "unavailable" | "unknown";
export type CatalogModel = Pick<
  AvailableModel,
  "id" | "name" | "cost" | "context_window"
> & {
  availability: CatalogAvailability;
  creditValues?: Partial<Record<DealPlanTier, number>>;
};

export function hasKnownPrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function hasKnownBasePrices(model: CatalogModel): boolean {
  return hasKnownPrice(model.cost?.input) && hasKnownPrice(model.cost?.output);
}

export function isFree(model: CatalogModel): boolean {
  return (
    model.cost?.input === 0 &&
    model.cost?.output === 0 &&
    (model.cost.cache_read ?? 0) === 0 &&
    (model.cost.cache_write ?? 0) === 0 &&
    !Object.keys(model.cost).some((key) => key.startsWith("context_over_"))
  );
}

export function formatPrice(value: unknown): string {
  if (!hasKnownPrice(value)) return "—";
  if (value === 0) return "Free";
  if (value < 0.00005) return `$${value.toPrecision(2)}/M`;
  if (value < 0.01) return `$${value.toFixed(4)}/M`;
  if (value < 1) return `$${value.toFixed(3)}/M`;
  return `$${value.toFixed(2)}/M`;
}

export function compareCatalogModels(a: CatalogModel, b: CatalogModel): number {
  const aKnown = hasKnownBasePrices(a);
  const bKnown = hasKnownBasePrices(b);
  if (aKnown !== bKnown) return aKnown ? -1 : 1;
  if (aKnown && bKnown) {
    const aFree = isFree(a);
    const bFree = isFree(b);
    if (aFree !== bFree) return aFree ? -1 : 1;
    const difference = (a.cost?.output ?? 0) - (b.cost?.output ?? 0);
    if (difference !== 0) return difference;
  }
  return a.name.localeCompare(b.name);
}

export function catalogAvailability(
  id: string,
  availableIds: ReadonlySet<string> | null,
  hardBlocked: boolean,
): CatalogAvailability {
  if (hardBlocked) return "unavailable";
  if (!availableIds) return "unknown";
  return availableIds.has(id) ? "enabled" : "unavailable";
}

export function formatPlanAdjustedPrice(
  value: unknown,
  multiplier: number | undefined,
): string {
  if (!hasKnownPrice(value)) return "—";
  return formatPrice(
    multiplier === undefined ? value : computeBilledCostUsd(value, multiplier),
  );
}
