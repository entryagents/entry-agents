import "server-only";
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { db } from "@/lib/db/client";
import { sessions, users } from "@/lib/db/schema";
import {
  decodeVerifiedDeleteReceipt,
  matchesVerifiedDeleteArchive,
} from "@entry-agents/sandbox";

type Alias = { id: string; lifecycleVersion: number };
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
// Test-only schema; not in the live migration registry and no production caller.
// This is an attribution/intent record, NOT evidence that deletion or billing
// completed. It must never authorize a charge or a retry of provider deletion.
const intents = pgTable("staged_boxd_meter_intents", {
  operationId: text("operation_id").primaryKey(),
  owner: text("owner").notNull(),
  markerDigest: text("marker_digest").notNull(),
  machineDigest: text("machine_digest").notNull(),
  aliases: jsonb("aliases").$type<Alias[]>().notNull(),
  dispatchedAt: timestamp("dispatched_at").notNull(),
  status: text("status").notNull(),
  // Private provider lookup identity; never return it in customer responses.
  machineId: text("machine_id"),
  marker: text("marker"),
  deletionVerifiedAt: timestamp("deletion_verified_at"),
});

const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const id = (v: string) =>
  typeof v === "string" && /^[a-zA-Z0-9_.:/-]{1,192}$/.test(v);

/** Candidate for the same transaction that publishes verified-delete
 * settlement. The caller must retain existing positive deletion proof,
 * archive readback and admission fences. This helper proves attribution,
 * never the provider outcome or a final metered amount.
 */
export async function persistStagedBoxdMeterIntentTx(
  tx: Tx,
  input: {
    owner: string;
    machineId: string;
    protectedMachineId: string;
    marker: string;
    aliases: readonly Alias[];
  },
): Promise<"captured" | "duplicate" | "conflict" | "invalid"> {
  if (
    !id(input.owner) ||
    !id(input.machineId) ||
    !id(input.protectedMachineId) ||
    input.machineId === input.protectedMachineId ||
    typeof input.marker !== "string" ||
    input.marker.length > 2048 ||
    !Array.isArray(input.aliases) ||
    input.aliases.length === 0 ||
    input.aliases.length > 128 ||
    input.aliases.some(
      (a) =>
        !a ||
        !id(a.id) ||
        !Number.isSafeInteger(a.lifecycleVersion) ||
        a.lifecycleVersion < 0 ||
        a.lifecycleVersion > 2147483647,
    )
  )
    return "invalid";
  const aliases = input.aliases
    .map(({ id, lifecycleVersion }) => ({ id, lifecycleVersion }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (new Set(aliases.map((a) => a.id)).size !== aliases.length)
    return "invalid";
  const receipt = decodeVerifiedDeleteReceipt(input.marker);
  if (!receipt || receipt.machine !== hash(input.machineId)) return "invalid";
  const operationId = hash(
    JSON.stringify([
      "entry-boxd-physical-meter-intent-v1",
      receipt.endpoint,
      receipt.account,
      receipt.zone,
      receipt.org,
      receipt.machine,
    ]),
  );
  const candidate = {
    operationId,
    owner: input.owner,
    machineId: input.machineId,
    marker: input.marker,
    machineDigest: receipt.machine,
    markerDigest: hash(input.marker),
    aliases,
    dispatchedAt: new Date(receipt.dispatchedAt),
    status: "meter_unconfirmed",
  };
  const same = (prior: typeof intents.$inferSelect) =>
    prior.owner === candidate.owner &&
    prior.machineId === candidate.machineId &&
    prior.marker === candidate.marker &&
    prior.machineDigest === candidate.machineDigest &&
    prior.markerDigest === candidate.markerDigest &&
    prior.dispatchedAt.getTime() === candidate.dispatchedAt.getTime() &&
    prior.aliases.length === candidate.aliases.length &&
    prior.aliases.every(
      (a, index) =>
        a.id === candidate.aliases[index]?.id &&
        a.lifecycleVersion === candidate.aliases[index]?.lifecycleVersion,
    );

  // Canonical owner lock first; matches shared-credit and cleanup order.
  const [owner] = await tx
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, input.owner))
    .for("update");
  if (!owner) return "invalid";
  const [prior] = await tx
    .select()
    .from(intents)
    .where(eq(intents.operationId, operationId))
    .limit(1);
  if (prior) return same(prior) ? "duplicate" : "conflict";

  const rows = await tx
    .select({
      id: sessions.id,
      owner: sessions.userId,
      lifecycleState: sessions.lifecycleState,
      lifecycleVersion: sessions.lifecycleVersion,
      marker: sessions.lifecycleRunId,
      snapshotUrl: sessions.snapshotUrl,
      snapshotBytes: sessions.snapshotSizeBytes,
      snapshotCreatedAt: sessions.snapshotCreatedAt,
      activeSandboxCommand: sessions.activeSandboxCommand,
      provisioning: sessions.sandboxProvisioningRunId,
    })
    .from(sessions)
    .where(
      and(
        sql`${sessions.sandboxState}->>'type' = 'boxd'`,
        sql`${sessions.sandboxState}->>'machineId' = ${input.machineId}`,
      ),
    )
    .orderBy(sessions.id)
    .limit(129)
    .for("update");

  const byId = new Map(aliases.map((a) => [a.id, a.lifecycleVersion]));
  if (
    rows.length !== aliases.length ||
    rows.some(
      (r) =>
        r.owner !== input.owner ||
        byId.get(r.id) !== r.lifecycleVersion ||
        r.lifecycleState !== "hibernating" ||
        r.marker !== input.marker ||
        r.activeSandboxCommand ||
        r.provisioning ||
        !r.snapshotUrl ||
        !r.snapshotBytes ||
        !r.snapshotCreatedAt ||
        !matchesVerifiedDeleteArchive(
          input.marker,
          { snapshotUrl: r.snapshotUrl, bytes: r.snapshotBytes },
          r.snapshotCreatedAt,
        ),
    )
  )
    return "conflict";

  // A physical machine can have many session aliases, but one attribution.
  // Global unique operation identity also fences conflicting owners.
  const [inserted] = await tx
    .insert(intents)
    .values(candidate)
    .onConflictDoNothing()
    .returning({ id: intents.operationId });
  if (!inserted) return "conflict";
  return "captured";
}

/** Fixture-only reconciliation boundary. The trusted caller supplies the
 * existing authenticated Boxd read-only verifier; the persisted exact target
 * is used after aliases disappear. A successful deletion proof says nothing
 * about final meter cost. No provider mutation and no wallet writes.
 */
export async function reconcileStagedBoxdDeletion(input: {
  owner: string;
  operationId: string;
  protectedMachineId: string;
  confirmDeletion: (marker: string, machineId: string) => Promise<boolean>;
}): Promise<"confirmed" | "duplicate" | "unconfirmed" | "conflict"> {
  if (
    !id(input.owner) ||
    !id(input.protectedMachineId) ||
    !/^[a-f0-9]{64}$/.test(input.operationId)
  )
    return "conflict";
  const [intent] = await db
    .select()
    .from(intents)
    .where(
      and(
        eq(intents.owner, input.owner),
        eq(intents.operationId, input.operationId),
      ),
    )
    .limit(1);
  if (!intent) return "conflict";
  // Legacy fixture rows persisted only a digest and lack recoverable input.
  // They remain unconfirmed; never reconstruct provider identity by guessing.
  if (!intent.machineId || !intent.marker) return "unconfirmed";
  if (intent.machineId === input.protectedMachineId) return "conflict";
  if (
    intent.machineDigest !== hash(intent.machineId) ||
    intent.markerDigest !== hash(intent.marker)
  )
    return "conflict";
  const receipt = decodeVerifiedDeleteReceipt(intent.marker);
  if (
    !receipt ||
    receipt.machine !== intent.machineDigest ||
    receipt.dispatchedAt !== intent.dispatchedAt.getTime() ||
    hash(
      JSON.stringify([
        "entry-boxd-physical-meter-intent-v1",
        receipt.endpoint,
        receipt.account,
        receipt.zone,
        receipt.org,
        receipt.machine,
      ]),
    ) !== intent.operationId
  )
    return "conflict";
  if (intent.status === "deletion_confirmed_meter_unconfirmed")
    return intent.deletionVerifiedAt ? "duplicate" : "conflict";
  if (intent.status !== "meter_unconfirmed" || intent.deletionVerifiedAt)
    return "conflict";
  try {
    if (!(await input.confirmDeletion(intent.marker, intent.machineId)))
      return "unconfirmed";
  } catch {
    return "unconfirmed";
  }
  return db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, input.owner))
      .for("update");
    if (!owner) return "conflict";
    // The provider check was outside the DB transaction. Compare the entire
    // immutable lookup binding before publishing its observed result.
    const [current] = await tx
      .select()
      .from(intents)
      .where(
        and(
          eq(intents.owner, input.owner),
          eq(intents.operationId, input.operationId),
        ),
      )
      .for("update");
    if (
      !current ||
      current.marker !== intent.marker ||
      current.machineId !== intent.machineId ||
      current.markerDigest !== intent.markerDigest ||
      current.machineDigest !== intent.machineDigest ||
      current.dispatchedAt.getTime() !== intent.dispatchedAt.getTime()
    )
      return "conflict";
    if (current.status === "deletion_confirmed_meter_unconfirmed")
      return current.deletionVerifiedAt ? "duplicate" : "conflict";
    if (current.status !== "meter_unconfirmed" || current.deletionVerifiedAt)
      return "conflict";
    await tx
      .update(intents)
      .set({
        status: "deletion_confirmed_meter_unconfirmed",
        deletionVerifiedAt: new Date(),
      })
      .where(
        and(
          eq(intents.owner, input.owner),
          eq(intents.operationId, input.operationId),
        ),
      );
    return "confirmed";
  });
}
