import "server-only";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { imageModelPolicies, userImageModelPreferences } from "@/lib/db/schema";
import { getDefaultImageModelId } from "@/lib/db/platform-settings";
import {
  imageModelPolicySchema,
  parseImageModelPolicy,
  safeImageModelPolicy,
  type ImageModelPolicy,
} from "./image-model-policy";

const SINGLETON = "singleton";
export interface ImagePolicySnapshot {
  revision: number;
  policy: ImageModelPolicy;
}

export async function readImageModelPolicy(): Promise<ImagePolicySnapshot> {
  const [row] = await db
    .select({
      revision: imageModelPolicies.revision,
      policy: imageModelPolicies.policy,
    })
    .from(imageModelPolicies)
    .where(eq(imageModelPolicies.id, SINGLETON))
    .limit(1);
  if (row)
    return {
      revision: row.revision,
      policy: parseImageModelPolicy(row.policy),
    };
  // A configured old default survives the migration; platform/tier enable
  // switches stay off until an administrator explicitly enables them.
  return {
    revision: 0,
    policy: safeImageModelPolicy(await getDefaultImageModelId()),
  };
}

/** No stale admin form overwrites a newer access decision. */
export async function writeImageModelPolicy(
  policy: ImageModelPolicy,
  expectedRevision: number,
  adminId: string,
): Promise<number | null> {
  const valid = imageModelPolicySchema.parse(policy);
  if (
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 0 ||
    expectedRevision >= 2_147_483_647
  )
    return null;
  if (expectedRevision === 0) {
    const [row] = await db
      .insert(imageModelPolicies)
      .values({ id: SINGLETON, revision: 1, policy: valid, updatedBy: adminId })
      .onConflictDoNothing({ target: imageModelPolicies.id })
      .returning({ revision: imageModelPolicies.revision });
    return row?.revision ?? null;
  }
  const [row] = await db
    .update(imageModelPolicies)
    .set({
      revision: expectedRevision + 1,
      policy: valid,
      updatedBy: adminId,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(imageModelPolicies.id, SINGLETON),
        eq(imageModelPolicies.revision, expectedRevision),
      ),
    )
    .returning({ revision: imageModelPolicies.revision });
  return row?.revision ?? null;
}
export async function readPreferredImageModelId(
  userId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ id: userImageModelPreferences.modelId })
    .from(userImageModelPreferences)
    .where(eq(userImageModelPreferences.userId, userId))
    .limit(1);
  return row?.id ?? null;
}
export async function writePreferredImageModelId(
  userId: string,
  modelId: string | null,
): Promise<void> {
  if (modelId !== null && !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(modelId))
    throw new Error("Invalid image model.");
  await db
    .insert(userImageModelPreferences)
    .values({ userId, modelId })
    .onConflictDoUpdate({
      target: userImageModelPreferences.userId,
      set: { modelId, updatedAt: new Date() },
    });
}
