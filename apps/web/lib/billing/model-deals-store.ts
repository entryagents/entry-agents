import "server-only";

import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { platformSettings } from "@/lib/db/schema";
import {
  getDefaultModelDealsConfig,
  isValidCreditValueMultiplier,
  MODEL_DEALS_SETTINGS_ID,
  preserveLegacyModelDealRules,
  type ModelDealsConfig,
  type ModelDealRule,
} from "./model-deals";

function validRule(rule: ModelDealRule): boolean {
  return (
    typeof rule?.enabled === "boolean" &&
    typeof rule.stretchMultiplier === "number" &&
    Number.isFinite(rule.stretchMultiplier) &&
    rule.stretchMultiplier >= 0 &&
    rule.stretchMultiplier <= 20 &&
    (rule.creditValueMultiplier === undefined ||
      isValidCreditValueMultiplier(rule.creditValueMultiplier))
  );
}

function decodeConfig(raw: string | null | undefined): ModelDealsConfig {
  if (!raw) return getDefaultModelDealsConfig();
  const parsed = JSON.parse(raw) as ModelDealsConfig;
  if (
    !parsed?.autoRoute ||
    !Array.isArray(parsed.deals) ||
    new Set(
      parsed.deals.map((entry) =>
        typeof entry?.modelId === "string"
          ? entry.modelId.trim().toLowerCase()
          : "",
      ),
    ).size !== parsed.deals.length ||
    !parsed.deals.every(
      (entry) =>
        typeof entry.modelId === "string" &&
        !!entry.byPlan &&
        validRule(entry.defaultRule) &&
        Object.values(entry.byPlan).every(
          (rule) => rule !== undefined && validRule(rule),
        ),
    )
  ) {
    throw new Error("Invalid stored model credit policy");
  }
  return {
    ...parsed,
    updatedAt: parsed.updatedAt ?? new Date(0).toISOString(),
  };
}

async function readModelDealsRow() {
  const [row] = await db
    .select({ disabledReason: platformSettings.disabledReason })
    .from(platformSettings)
    .where(eq(platformSettings.id, MODEL_DEALS_SETTINGS_ID))
    .limit(1);
  return row;
}

/** Money policy is read from the authoritative DB at each admission or
 * disclosure, not a process-local cache. A transient DB/parse failure is
 * not permission to charge the user at a potentially different price. */
export async function getModelDealsConfig(): Promise<ModelDealsConfig> {
  return decodeConfig((await readModelDealsRow())?.disabledReason);
}

export class StaleModelDealPolicyError extends Error {
  constructor() {
    super("Model credit settings changed elsewhere. Refresh before saving.");
    this.name = "StaleModelDealPolicyError";
  }
}

export async function saveModelDealsConfig(
  next: ModelDealsConfig,
  expectedUpdatedAt: string,
): Promise<ModelDealsConfig> {
  const row = await readModelDealsRow();
  const current = decodeConfig(row?.disabledReason);
  if (current.updatedAt !== expectedUpdatedAt)
    throw new StaleModelDealPolicyError();
  const now = new Date(Math.max(Date.now(), Date.parse(current.updatedAt) + 1));
  const stamped: ModelDealsConfig = preserveLegacyModelDealRules(current, {
    ...next,
    updatedAt: now.toISOString(),
  });
  const serialized = JSON.stringify(stamped);
  // Validate the exact transformed value that future turns will read.
  decodeConfig(serialized);

  // Guard the exact previous value, not just its timestamp. A DB-side edit
  // or competing admin window must never be silently overwritten.
  const [saved] = await db
    .insert(platformSettings)
    .values({
      id: MODEL_DEALS_SETTINGS_ID,
      disabledReason: serialized,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: platformSettings.id,
      set: {
        disabledReason: serialized,
        updatedAt: now,
      },
      setWhere: sql`${platformSettings.disabledReason} IS NOT DISTINCT FROM ${row?.disabledReason ?? null}`,
    })
    .returning({ id: platformSettings.id });
  if (!saved) throw new StaleModelDealPolicyError();
  return stamped;
}
