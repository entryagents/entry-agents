import "server-only";

import { eq } from "drizzle-orm";
import { db } from "./client";
import { platformSettings } from "./schema";

/**
 * Singleton row id -- there is exactly one platform_settings row, upserted
 * in place on every admin change. See schema.ts's platformSettings comment
 * for why a singleton table instead of a generic key/value store: this is
 * the only platform-wide setting so far, and a real column beats a
 * stringly-typed KV row for the boolean + reason pair.
 */
const SETTINGS_ID = "singleton";

export interface FreeTierGateStatus {
  enabled: boolean;
  reason: string | null;
}

const DEFAULT_STATUS: FreeTierGateStatus = { enabled: true, reason: null };

/**
 * Read fresh from the DB every call, deliberately no caching -- this is
 * polled every ~150ms from inside an in-flight chat turn's stop monitor
 * (see startStopMonitor in app/workflows/chat.ts) specifically so an admin
 * flipping the switch takes effect on already-streaming turns within one
 * poll tick, not after some cache TTL. A single-row indexed read is cheap
 * enough for that polling cadence.
 */
export async function getFreeTierGateStatus(): Promise<FreeTierGateStatus> {
  const [row] = await db
    .select({
      freeTierEnabled: platformSettings.freeTierEnabled,
      disabledReason: platformSettings.disabledReason,
    })
    .from(platformSettings)
    .where(eq(platformSettings.id, SETTINGS_ID))
    .limit(1);

  if (!row) {
    return DEFAULT_STATUS;
  }

  return { enabled: row.freeTierEnabled, reason: row.disabledReason };
}

export async function setFreeTierGateStatus(
  enabled: boolean,
  reason: string | null,
  updatedBy: string,
): Promise<void> {
  await db
    .insert(platformSettings)
    .values({
      id: SETTINGS_ID,
      freeTierEnabled: enabled,
      disabledReason: reason,
      updatedBy,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: platformSettings.id,
      set: {
        freeTierEnabled: enabled,
        disabledReason: reason,
        updatedBy,
        updatedAt: new Date(),
      },
    });
}

export interface PlatformSettingsRow {
  freeTierEnabled: boolean;
  disabledReason: string | null;
  /** Chat-title generation model; null = code fallback. */
  titleModelId: string | null;
  updatedBy: string | null;
  updatedAt: Date;
}

/**
 * The model used to generate chat titles, or null when no admin override
 * is set (the route then uses FALLBACK_TITLE_MODEL_ID).
 *
 * A dedicated single-field read rather than getPlatformSettingsRow(): the
 * title route runs on every new chat and only needs this one column.
 */
export async function getTitleModelId(): Promise<string | null> {
  const [row] = await db
    .select({ titleModelId: platformSettings.titleModelId })
    .from(platformSettings)
    .where(eq(platformSettings.id, SETTINGS_ID))
    .limit(1);

  return row?.titleModelId ?? null;
}

/** Admin override for the chat-title model. Empty/whitespace clears it
 * back to the code fallback. */
export async function setTitleModelId(
  modelId: string | null,
  updatedBy: string,
): Promise<void> {
  const normalized = modelId?.trim() || null;

  await db
    .insert(platformSettings)
    .values({
      id: SETTINGS_ID,
      titleModelId: normalized,
      updatedBy,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: platformSettings.id,
      set: {
        titleModelId: normalized,
        updatedBy,
        updatedAt: new Date(),
      },
    });
}

const FREE_TIER_MODEL_SETTINGS_ID = "free_tier_model";

/**
 * Parses the admin-configured free tier model setting into structured access rules.
 * - "__all__": all live models are unlocked for Free-plan users
 * - null / "" / "__none__": no free tier models are unlocked (until admin configures one)
 * - otherwise: one or more comma-separated model IDs unlocked by admin
 */
export function parseAdminFreeTierModels(
  configured: string | null | undefined,
): {
  allowAll: boolean;
  allowedModelIds: string[];
  primaryModelId: string | null;
} {
  const trimmed = configured?.trim() ?? "";
  if (!trimmed || trimmed === "__none__") {
    return {
      allowAll: false,
      allowedModelIds: [],
      primaryModelId: null,
    };
  }
  if (trimmed === "__all__") {
    return {
      allowAll: true,
      allowedModelIds: [],
      primaryModelId: null,
    };
  }
  const allowedModelIds = trimmed
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  return {
    allowAll: false,
    allowedModelIds,
    primaryModelId: allowedModelIds[0] ?? null,
  };
}

/**
 * Returns the admin-configured free tier model ID (or comma-separated IDs),
 * "__all__" if all models are unlocked for free users, or null if no free
 * model is unlocked. There is no hardcoded code fallback.
 */
export async function getFreeTierModelId(): Promise<string | null> {
  const [row] = await db
    .select({ titleModelId: platformSettings.titleModelId })
    .from(platformSettings)
    .where(eq(platformSettings.id, FREE_TIER_MODEL_SETTINGS_ID))
    .limit(1);

  return row?.titleModelId ?? null;
}

export async function setFreeTierModelId(
  modelId: string | null,
  updatedBy: string,
): Promise<void> {
  const trimmed = modelId?.trim() || null;
  const normalized = trimmed === "__none__" ? null : trimmed;

  await db
    .insert(platformSettings)
    .values({
      id: FREE_TIER_MODEL_SETTINGS_ID,
      titleModelId: normalized,
      updatedBy,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: platformSettings.id,
      set: {
        titleModelId: normalized,
        updatedBy,
        updatedAt: new Date(),
      },
    });
}

const AUTO_MODE_SETTINGS_ID = "auto_mode";

/**
 * Returns whether Auto mode (smart model routing) is enabled platform-wide.
 * Defaults to true when no admin override row exists yet.
 */
export async function getAutoModeEnabled(): Promise<boolean> {
  const [row] = await db
    .select({ freeTierEnabled: platformSettings.freeTierEnabled })
    .from(platformSettings)
    .where(eq(platformSettings.id, AUTO_MODE_SETTINGS_ID))
    .limit(1);

  return row ? row.freeTierEnabled : true;
}

export async function setAutoModeEnabled(
  enabled: boolean,
  updatedBy: string,
): Promise<void> {
  await db
    .insert(platformSettings)
    .values({
      id: AUTO_MODE_SETTINGS_ID,
      freeTierEnabled: enabled,
      updatedBy,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: platformSettings.id,
      set: {
        freeTierEnabled: enabled,
        updatedBy,
        updatedAt: new Date(),
      },
    });
}

/** For the admin settings page -- includes audit fields the gate check itself doesn't need. */
export async function getPlatformSettingsRow(): Promise<PlatformSettingsRow> {
  const [row] = await db
    .select()
    .from(platformSettings)
    .where(eq(platformSettings.id, SETTINGS_ID))
    .limit(1);

  if (!row) {
    return {
      freeTierEnabled: true,
      disabledReason: null,
      titleModelId: null,
      updatedBy: null,
      updatedAt: new Date(0),
    };
  }

  return {
    freeTierEnabled: row.freeTierEnabled,
    disabledReason: row.disabledReason,
    titleModelId: row.titleModelId,
    updatedBy: row.updatedBy,
    updatedAt: row.updatedAt,
  };
}

// This dedicated configuration row follows the existing per-purpose setting
// pattern; it never replaces the actual chat-title or free-tier setting.
const IMAGE_MODEL_SETTINGS_ID = "image_generation_model";

export async function getDefaultImageModelId(): Promise<string | null> {
  const [row] = await db
    .select({ modelId: platformSettings.titleModelId })
    .from(platformSettings)
    .where(eq(platformSettings.id, IMAGE_MODEL_SETTINGS_ID))
    .limit(1);
  return row?.modelId ?? null;
}

export async function setDefaultImageModelId(
  modelId: string | null,
  updatedBy: string,
): Promise<void> {
  const value = modelId?.trim() || null;
  await db
    .insert(platformSettings)
    .values({
      id: IMAGE_MODEL_SETTINGS_ID,
      titleModelId: value,
      updatedBy,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: platformSettings.id,
      set: { titleModelId: value, updatedBy, updatedAt: new Date() },
    });
}
