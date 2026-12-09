import "server-only";

import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { platformSettings } from "@/lib/db/schema";
import {
  getDefaultSandboxPolicyConfig,
  SANDBOX_POLICY_SETTINGS_ID,
  type SandboxPolicyConfig,
} from "./sandbox-metering";

const CACHE_TTL_MS = 30_000;
let cachedConfig: { value: SandboxPolicyConfig; expiresAt: number } | null =
  null;

export function invalidateSandboxPolicyCache(): void {
  cachedConfig = null;
}

export async function getSandboxPolicyConfig(): Promise<SandboxPolicyConfig> {
  const now = Date.now();
  if (cachedConfig && now < cachedConfig.expiresAt) {
    return cachedConfig.value;
  }

  const defaults = getDefaultSandboxPolicyConfig();
  try {
    const [row] = await db
      .select({ disabledReason: platformSettings.disabledReason })
      .from(platformSettings)
      .where(eq(platformSettings.id, SANDBOX_POLICY_SETTINGS_ID))
      .limit(1);

    if (row?.disabledReason) {
      const parsed = JSON.parse(
        row.disabledReason,
      ) as Partial<SandboxPolicyConfig>;
      const merged: SandboxPolicyConfig = {
        updatedAt: parsed.updatedAt ?? defaults.updatedAt,
        standardOverflowCentsPerHour:
          typeof parsed.standardOverflowCentsPerHour === "number" &&
          Number.isFinite(parsed.standardOverflowCentsPerHour) &&
          parsed.standardOverflowCentsPerHour >= 0
            ? parsed.standardOverflowCentsPerHour
            : defaults.standardOverflowCentsPerHour,
        heavyOverflowCentsPerHour:
          typeof parsed.heavyOverflowCentsPerHour === "number" &&
          Number.isFinite(parsed.heavyOverflowCentsPerHour) &&
          parsed.heavyOverflowCentsPerHour >= 0
            ? parsed.heavyOverflowCentsPerHour
            : defaults.heavyOverflowCentsPerHour,
        ultraOverflowCentsPerHour:
          typeof parsed.ultraOverflowCentsPerHour === "number" &&
          Number.isFinite(parsed.ultraOverflowCentsPerHour) &&
          parsed.ultraOverflowCentsPerHour >= 0
            ? parsed.ultraOverflowCentsPerHour
            : defaults.ultraOverflowCentsPerHour,
        includedHoursByPlan: {
          ...defaults.includedHoursByPlan,
          ...parsed.includedHoursByPlan,
        },
        maxConcurrentVmsByTier: {
          ...defaults.maxConcurrentVmsByTier!,
          ...parsed.maxConcurrentVmsByTier,
        },
        maxConcurrentVcpusByTier: {
          ...defaults.maxConcurrentVcpusByTier!,
          ...parsed.maxConcurrentVcpusByTier,
        },
        idleDestroySeconds: {
          ...defaults.idleDestroySeconds,
          ...parsed.idleDestroySeconds,
        },
      };
      cachedConfig = { value: merged, expiresAt: now + CACHE_TTL_MS };
      return merged;
    }
  } catch (err) {
    console.warn(
      "[billing/sandbox-policy] Failed to read platform_settings override; falling back to defaults:",
      err instanceof Error ? err.message : err,
    );
  }

  cachedConfig = { value: defaults, expiresAt: now + CACHE_TTL_MS };
  return defaults;
}

export async function saveSandboxPolicyConfig(
  next: SandboxPolicyConfig,
): Promise<SandboxPolicyConfig> {
  const stamped: SandboxPolicyConfig = {
    ...next,
    updatedAt: new Date().toISOString(),
  };
  const serialized = JSON.stringify(stamped);

  await db
    .insert(platformSettings)
    .values({
      id: SANDBOX_POLICY_SETTINGS_ID,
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
