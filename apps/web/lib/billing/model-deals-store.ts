import "server-only";

import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { platformSettings } from "@/lib/db/schema";
import {
  getDefaultModelDealsConfig,
  MODEL_DEALS_SETTINGS_ID,
  type ModelDealsConfig,
} from "./model-deals";

const CACHE_TTL_MS = 30_000;
let cachedConfig: { value: ModelDealsConfig; expiresAt: number } | null = null;

export function invalidateModelDealsCache(): void {
  cachedConfig = null;
}

export async function getModelDealsConfig(): Promise<ModelDealsConfig> {
  const now = Date.now();
  if (cachedConfig && now < cachedConfig.expiresAt) {
    return cachedConfig.value;
  }

  try {
    const [row] = await db
      .select({ disabledReason: platformSettings.disabledReason })
      .from(platformSettings)
      .where(eq(platformSettings.id, MODEL_DEALS_SETTINGS_ID))
      .limit(1);

    if (row?.disabledReason) {
      const parsed = JSON.parse(
        row.disabledReason,
      ) as Partial<ModelDealsConfig>;
      if (Array.isArray(parsed.deals) && parsed.autoRoute) {
        const value: ModelDealsConfig = {
          updatedAt: parsed.updatedAt ?? new Date().toISOString(),
          autoRoute: parsed.autoRoute,
          deals: parsed.deals,
        };
        cachedConfig = { value, expiresAt: now + CACHE_TTL_MS };
        return value;
      }
    }
  } catch (err) {
    console.warn(
      "[billing/model-deals] Failed to read platform_settings override; falling back to defaults:",
      err instanceof Error ? err.message : err,
    );
  }

  const fallback = getDefaultModelDealsConfig();
  cachedConfig = { value: fallback, expiresAt: now + CACHE_TTL_MS };
  return fallback;
}

export async function saveModelDealsConfig(
  next: ModelDealsConfig,
): Promise<ModelDealsConfig> {
  const stamped: ModelDealsConfig = {
    ...next,
    updatedAt: new Date().toISOString(),
  };
  const serialized = JSON.stringify(stamped);

  await db
    .insert(platformSettings)
    .values({
      id: MODEL_DEALS_SETTINGS_ID,
      disabledReason: serialized,
    })
    .onConflictDoUpdate({
      target: platformSettings.id,
      set: {
        disabledReason: serialized,
        updatedAt: new Date(),
      },
    });

  cachedConfig = { value: stamped, expiresAt: Date.now() + CACHE_TTL_MS };
  return stamped;
}
