/* eslint-disable unicorn/prefer-bigint-literals -- The web tsconfig targets ES2017. */
import "server-only";
import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import {
  billingUsageEvents,
  creditOperationHolds as holds,
  creditOperationHoldLots as allocations,
  creditLots,
  creditTransactions,
  users,
} from "@/lib/db/schema";
import { allocateSpend } from "./credit-lot-policy";
import { prepareLots, syncPlanPool } from "./credit-lots";

/**
 * Staged authority. No runtime producer may invoke this store until all
 * spend admission/settlement writers are coordinated and the expiry and
 * missing receipt policy is approved. There is intentionally no env switch.
 */
export function sharedCreditHoldAuthorityReady(): false {
  return false;
}
export function getRuntimeSharedCreditHoldAuthority(): null {
  return null;
}
type Hold = typeof holds.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const ACTIVE = ["held", "dispatched", "unknown", "blocked"] as const;
const MAX_HOLDS = 128;
const MAX_LOTS = 256;
const MICROS_PER_CENT = 10_000;
const MAX_MICROS = 2_147_483_647;
const identifier = (value: string) => /^[A-Za-z0-9_.:/-]{1,192}$/.test(value);
const digest = (value: string) => /^[a-f0-9]{64}$/.test(value);
const validMicros = (value: number) =>
  Number.isSafeInteger(value) && value >= 0 && value <= MAX_MICROS;
export type CreditHoldScope = {
  owner: string;
  attempt: string;
  producer: "language" | "image" | "sandbox" | "compaction" | "other";
  model: string;
  tariff: string;
};
function validScope(scope: CreditHoldScope): boolean {
  return (
    identifier(scope.owner) &&
    identifier(scope.attempt) &&
    // The main-step namespace has one canonical owner/attempt identity.
    // Sibling debit references and malformed variants are never independent holds.
    (!scope.attempt.startsWith("wrun_") ||
      !scope.attempt.includes(":main-step:") ||
      (scope.producer === "language" &&
        mainStepBillingFamily(scope.attempt) === scope.attempt)) &&
    ["language", "image", "sandbox", "compaction", "other"].includes(
      scope.producer,
    ) &&
    identifier(scope.model) &&
    digest(scope.tariff)
  );
}
function holdId(scope: CreditHoldScope): string {
  return createHash("sha256")
    .update(
      JSON.stringify(["shared-credit-hold-v1", scope.owner, scope.attempt]),
    )
    .digest("hex");
}
function matches(row: Hold, scope: CreditHoldScope): boolean {
  return (
    row.owner === scope.owner &&
    row.attempt === scope.attempt &&
    row.producer === scope.producer &&
    row.model === scope.model &&
    row.tariff === scope.tariff
  );
}
async function readHold(
  tx: Tx,
  scope: CreditHoldScope,
): Promise<Hold | undefined> {
  const [row] = await tx
    .select()
    .from(holds)
    .where(and(eq(holds.id, holdId(scope)), eq(holds.owner, scope.owner)))
    .for("update");
  return row;
}
async function loadActive(tx: Tx, owner: string) {
  const rows = await tx
    .select()
    .from(holds)
    .where(and(eq(holds.owner, owner), inArray(holds.state, [...ACTIVE])))
    .limit(MAX_HOLDS + 1);
  if (rows.length > MAX_HOLDS) return null;
  const reserved = rows.length
    ? await tx
        .select()
        .from(allocations)
        .where(
          and(
            eq(allocations.owner, owner),
            inArray(
              allocations.holdId,
              rows.map((r) => r.id),
            ),
          ),
        )
        .limit(MAX_HOLDS * MAX_LOTS + 1)
    : [];
  if (reserved.length > MAX_HOLDS * MAX_LOTS) return null;
  const byLot = new Map<string, number>();
  for (const row of reserved)
    byLot.set(row.lotId, (byLot.get(row.lotId) ?? 0) + row.reservedCents);
  return { rows, byLot, reserved };
}

/**
 * Sample expiry time only after the transaction owns the user's billing row.
 * prepareLots itself acquires this lock, so passing a Date created before
 * that call can let a queued transaction authorize against an expired lot.
 * Re-acquiring our own row lock is safe and leaves other callers unchanged.
 */
async function prepareLockedAccount(tx: Tx, owner: string) {
  const [locked] = await tx
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, owner))
    .for("update");
  if (!locked) throw new Error("Shared credit hold owner not found");
  const now = new Date();
  const prepared = await prepareLots(tx, owner, now);
  return { now, prepared };
}

type ActiveHolds = NonNullable<Awaited<ReturnType<typeof loadActive>>>;
type LotSlice = { id: string; cents: number };
function availableMicros(balanceCents: number, carry: number): bigint {
  return BigInt(balanceCents) * BigInt(MICROS_PER_CENT) - BigInt(carry);
}
function outstandingMicros(rows: readonly Hold[]): bigint {
  return rows.reduce(
    (sum, row) =>
      sum + BigInt(Math.max(row.maximumMicros, row.billedMicros ?? 0)),
    BigInt(0),
  );
}

/** Re-prove original lot identity, expiry and unconsumed backing under the
 * account lock. The allocation's whole-cent capacity is immutable. A final
 * positive fractional charge still needs backing even if no whole cent
 * moves today; the global carry must not advance against an expired lot. */
async function validateHeldAllocation(
  tx: Tx,
  row: Hold,
  active: ActiveHolds,
  now: Date,
  requiredCents: number,
): Promise<{ ok: true; slices: LotSlice[] } | { ok: false; reason: string }> {
  const own = active.reserved
    .filter((a) => a.holdId === row.id)
    .sort((a, b) => a.sequence - b.sequence);
  const maximumCents = Math.ceil(row.maximumMicros / MICROS_PER_CENT);
  if (
    requiredCents < 0 ||
    requiredCents > maximumCents ||
    own.reduce((sum, a) => sum + a.reservedCents, 0) !== maximumCents ||
    own.some(
      (a, index) =>
        a.sequence !== index || a.owner !== row.owner || a.reservedCents <= 0,
    )
  )
    return { ok: false, reason: "allocation_incomplete" };
  let remaining = requiredCents;
  const slices: LotSlice[] = [];
  for (const reserved of own) {
    if (remaining === 0) break;
    const [lot] = await tx
      .select()
      .from(creditLots)
      .where(
        and(
          eq(creditLots.id, reserved.lotId),
          eq(creditLots.userId, row.owner),
        ),
      )
      .for("update");
    if (
      !lot ||
      lot.expiresAt.getTime() !== reserved.expiresAt.getTime() ||
      lot.expiresAt <= now
    )
      return { ok: false, reason: "original_lot_expired_or_changed" };
    if (lot.remainingCents < (active.byLot.get(lot.id) ?? 0))
      return { ok: false, reason: "held_lot_consumed_elsewhere" };
    const cents = Math.min(remaining, reserved.reservedCents);
    slices.push({ id: lot.id, cents });
    remaining -= cents;
  }
  return remaining === 0
    ? { ok: true, slices }
    : { ok: false, reason: "allocation_incomplete" };
}

/** Existing runAgentStep reference family. This identifies a debit,
 * not the provider invocation: the latter still needs an exact receipt.
 */
export function mainStepBillingFamily(reference: string): string | null {
  const match =
    /^(wrun_[A-Za-z0-9_.-]{1,123}:main-step:[1-9][0-9]{0,7}(?::retry:[1-9][0-9]{0,7})?)(?::(?:midstream|final))?$/.exec(
      reference,
    );
  return match?.[1] ?? null;
}
function mainStepScopeFamily(scope: CreditHoldScope): string | null {
  return scope.producer === "language" &&
    mainStepBillingFamily(scope.attempt) === scope.attempt
    ? scope.attempt
    : null;
}
function familyReferences(base: string): string[] {
  return [base, `${base}:midstream`, `${base}:final`];
}
// Runtime image attempts and legacy image debits use the same canonical
// operation identity. Keep this separate from generic fixture hold IDs.
function imageScopeReference(scope: CreditHoldScope): string | null {
  return scope.producer === "image" && digest(scope.attempt)
    ? `image:${scope.attempt}`
    : null;
}
async function hasLegacyProducerDebit(
  tx: Tx,
  scope: CreditHoldScope,
): Promise<boolean> {
  const base = mainStepScopeFamily(scope);
  const image = imageScopeReference(scope);
  const references = base ? familyReferences(base) : image ? [image] : [];
  if (!references.length) return false;
  const [found] = await tx
    .select({ id: billingUsageEvents.id })
    .from(billingUsageEvents)
    .where(
      and(
        eq(billingUsageEvents.userId, scope.owner),
        inArray(billingUsageEvents.reference, references),
      ),
    )
    .limit(1);
  return Boolean(found);
}

/** Call only under the existing ledger's owner row lock. A staged hold,
 * including terminal/unknown, is not permission for the legacy debit
 * path to charge the same logical attempt. Never silently forgive a
 * post-effect legacy debit; the caller must retain/reconcile its evidence.
 * Runtime remains hard-off until all old producer admission is fenced.
 */
export async function assertLegacyMainStepFamilyUnclaimedTx(
  tx: Tx,
  owner: string,
  reference: string,
): Promise<void> {
  const base = mainStepBillingFamily(reference);
  if (!base) return;
  const [row] = await tx
    .select({ id: holds.id })
    .from(holds)
    .where(
      and(
        eq(holds.owner, owner),
        eq(holds.attempt, base),
        eq(holds.producer, "language"),
      ),
    )
    .limit(1);
  if (row)
    throw new Error(
      "Legacy main-step debit requires shared receipt reconciliation",
    );
}

/** The legacy metered ledger cannot acquire an image receipt already owned
 * by the coordinated producer. Call under the existing owner row lock. */
export async function assertLegacyImageReferenceUnclaimedTx(
  tx: Tx,
  owner: string,
  reference: string,
): Promise<void> {
  const attempt = /^image:([a-f0-9]{64})$/.exec(reference)?.[1];
  if (!attempt) return;
  const [row] = await tx
    .select({ id: holds.id })
    .from(holds)
    .where(
      and(
        eq(holds.owner, owner),
        eq(holds.attempt, attempt),
        eq(holds.producer, "image"),
      ),
    )
    .limit(1);
  if (row)
    throw new Error(
      "Legacy image debit requires shared receipt reconciliation",
    );
}

/** Defense in depth for a future coordinated cutover. The caller must
 * already hold the owner row lock. Uncoordinated debits, even from a
 * different attempt or producer, cannot spend reserved capacity. A
 * post-effect caller must durably reconcile the original usage; this
 * rejection is not evidence of zero spend. Do not activate until every
 * producer's admission and recovery paths are integrated. */
export async function assertNoActiveSharedCreditHoldTx(
  tx: Tx,
  owner: string,
): Promise<void> {
  const [active] = await tx
    .select({ id: holds.id })
    .from(holds)
    .where(and(eq(holds.owner, owner), inArray(holds.state, [...ACTIVE])))
    .limit(1);
  if (active)
    throw new Error("Legacy debit requires shared capacity reconciliation");
}

export async function reserveStagedCredit(
  scope: CreditHoldScope,
  maximumMicros: number,
) {
  if (!validScope(scope) || !validMicros(maximumMicros) || maximumMicros <= 0)
    return { outcome: "invalid" as const };
  return db.transaction((tx) =>
    reserveStagedCreditTx(tx, scope, maximumMicros),
  );
}

/** Staged compound operations may compose this exact hold reservation in
 * their own owner-locked transaction. No external work is authorized here. */
export async function reserveStagedCreditTx(
  tx: Tx,
  scope: CreditHoldScope,
  maximumMicros: number,
) {
  if (!validScope(scope) || !validMicros(maximumMicros) || maximumMicros <= 0)
    return { outcome: "invalid" as const };
  const { now, prepared } = await prepareLockedAccount(tx, scope.owner);
  const existing = await readHold(tx, scope);
  if (existing)
    return matches(existing, scope) && existing.maximumMicros === maximumMicros
      ? { outcome: "duplicate" as const, state: existing.state }
      : { outcome: "conflict" as const };
  if (await hasLegacyProducerDebit(tx, scope))
    return { outcome: "legacy_debit_present" as const };
  const active = await loadActive(tx, scope.owner);
  if (!active || active.rows.length >= MAX_HOLDS)
    return { outcome: "capacity" as const };
  // A verified but unsettled financial effect indicates the account's
  // admission assumptions no longer hold. Never spend more until resolved.
  if (active.rows.some((row) => row.state === "blocked"))
    return { outcome: "blocked_account" as const };
  const [account] = await tx
    .select({ carry: users.billingAccruedMicros })
    .from(users)
    .where(eq(users.id, scope.owner));
  if (!account || account.carry < 0 || account.carry >= MICROS_PER_CENT)
    return { outcome: "invalid" as const };
  if (
    availableMicros(prepared.balanceCents, account.carry) -
      outstandingMicros(active.rows) <
    BigInt(maximumMicros)
  )
    return { outcome: "insufficient" as const };
  const lots = await tx
    .select()
    .from(creditLots)
    .where(eq(creditLots.userId, scope.owner))
    .limit(MAX_LOTS + 1);
  if (lots.length > MAX_LOTS) return { outcome: "capacity" as const };
  // Whole-cent reserve is conservative for any possible sub-cent carry.
  // Reserve from the exact original lots once; never mint a refund lot.
  const maxCents = Math.ceil(maximumMicros / MICROS_PER_CENT);
  const available = lots.map((l) => ({
    ...l,
    remainingCents: Math.max(
      0,
      l.remainingCents - (active.byLot.get(l.id) ?? 0),
    ),
  }));
  const plan = allocateSpend(available, maxCents, now);
  if (plan.overflowCents > 0) return { outcome: "insufficient" as const };
  const id = holdId(scope);
  await tx.insert(holds).values({ id, ...scope, maximumMicros, state: "held" });
  await tx.insert(allocations).values(
    plan.takes.map((take, sequence) => ({
      holdId: id,
      owner: scope.owner,
      lotId: take.id,
      sequence,
      reservedCents: take.cents,
      expiresAt: lots.find((l) => l.id === take.id)!.expiresAt,
    })),
  );
  return { outcome: "reserved" as const };
}

/** Exactly one dispatch authorization. Lost acknowledgement never means
 * dispatch again. A separately proven dispatch protocol is still required. */
export async function transitionStagedCredit(
  scope: CreditHoldScope,
  action: "dispatch" | "unknown" | "cancel",
) {
  if (!validScope(scope)) return { outcome: "invalid" as const };
  return db.transaction((tx) => transitionStagedCreditTx(tx, scope, action));
}

/** Compound producers can authorize their effect in the same transaction
 * as their own attempt. The caller must never open a second transaction
 * while holding this owner row. */
export async function transitionStagedCreditTx(
  tx: Tx,
  scope: CreditHoldScope,
  action: "dispatch" | "unknown" | "cancel",
) {
  if (!validScope(scope)) return { outcome: "invalid" as const };
  const { now, prepared } = await prepareLockedAccount(tx, scope.owner);
  const row = await readHold(tx, scope);
  if (!row || !matches(row, scope)) return { outcome: "conflict" as const };
  if (action === "dispatch" && row.state === "held") {
    if (await hasLegacyProducerDebit(tx, scope))
      return { outcome: "legacy_debit_present" as const };
    // Reserve and dispatch are separate durable boundaries. Revalidate
    // before granting the one-shot effect authorization: a legacy
    // bypass, expiry or another blocked receipt may have intervened.
    const active = await loadActive(tx, scope.owner);
    if (!active) return { outcome: "capacity" as const };
    if (active.rows.some((r) => r.state === "blocked"))
      return { outcome: "blocked_account" as const };
    const allocation = await validateHeldAllocation(
      tx,
      row,
      active,
      now,
      Math.ceil(row.maximumMicros / MICROS_PER_CENT),
    );
    if (!allocation.ok)
      return {
        outcome: "allocation_unavailable" as const,
        reason: allocation.reason,
      };
    const [account] = await tx
      .select({ carry: users.billingAccruedMicros })
      .from(users)
      .where(eq(users.id, scope.owner));
    if (!account || account.carry < 0 || account.carry >= MICROS_PER_CENT)
      return { outcome: "invalid" as const };
    if (
      availableMicros(prepared.balanceCents, account.carry) <
      outstandingMicros(active.rows)
    )
      return { outcome: "insufficient" as const };
    await tx
      .update(holds)
      .set({
        state: "dispatched",
        dispatchedAt: now,
        updatedAt: now,
      })
      .where(eq(holds.id, row.id));
    return { outcome: "dispatch_once" as const };
  }
  if (
    action === "unknown" &&
    (row.state === "dispatched" || row.state === "unknown")
  ) {
    await tx
      .update(holds)
      .set({ state: "unknown", updatedAt: new Date() })
      .where(eq(holds.id, row.id));
    return { outcome: "unknown" as const };
  }
  if (action === "cancel" && row.state === "held") {
    // Authoritative non-dispatch: the only transition that permits the
    // caller to dispatch never happened. Unknown is never cancelled.
    await tx
      .update(holds)
      .set({ state: "cancelled", updatedAt: new Date() })
      .where(eq(holds.id, row.id));
    return { outcome: "cancelled" as const };
  }
  return { outcome: "not_permitted" as const, state: row.state };
}

export type VerifiedStagedCreditReceipt = {
  key: string;
  digest: string;
  billedMicros: number;
};
export async function settleStagedCredit(
  scope: CreditHoldScope,
  receipt: VerifiedStagedCreditReceipt,
) {
  if (
    !validScope(scope) ||
    !digest(receipt.key) ||
    !digest(receipt.digest) ||
    !validMicros(receipt.billedMicros)
  )
    return { outcome: "invalid" as const };
  return db.transaction((tx) => settleStagedCreditTx(tx, scope, receipt));
}

/** Settlement and a producer's durable artifact/usage publication share
 * the same transaction. A producer write failure rolls back the debit. */
export async function settleStagedCreditTx(
  tx: Tx,
  scope: CreditHoldScope,
  receipt: VerifiedStagedCreditReceipt,
) {
  if (
    !validScope(scope) ||
    !digest(receipt.key) ||
    !digest(receipt.digest) ||
    !validMicros(receipt.billedMicros)
  )
    return { outcome: "invalid" as const };
  const { now, prepared } = await prepareLockedAccount(tx, scope.owner);
  const row = await readHold(tx, scope);
  if (!row || !matches(row, scope)) return { outcome: "conflict" as const };
  const reference =
    mainStepScopeFamily(scope) ??
    imageScopeReference(scope) ??
    `shared-hold:${row.id}`;
  if (row.state === "settled" || row.state === "blocked") {
    if (
      row.receiptKey !== receipt.key ||
      row.receiptDigest !== receipt.digest ||
      row.billedMicros !== receipt.billedMicros
    )
      return { outcome: "conflict" as const };
    if (row.state === "settled") {
      // A terminal hold alone is not proof of the atomic financial
      // publication. Verify the canonical owner journal and debit on
      // readback; never repair a missing record by charging again.
      const [journal] = await tx
        .select({
          cost: billingUsageEvents.costMicros,
          model: billingUsageEvents.modelId,
        })
        .from(billingUsageEvents)
        .where(
          and(
            eq(billingUsageEvents.userId, scope.owner),
            eq(billingUsageEvents.reference, reference),
          ),
        )
        .limit(1);
      if (
        !journal ||
        journal.cost !== receipt.billedMicros ||
        journal.model !== scope.model ||
        row.chargedCents === null ||
        row.balanceAfter === null
      )
        return { outcome: "conflict" as const };
      const debits = await tx
        .select({
          cents: creditTransactions.amountCents,
          balance: creditTransactions.balanceAfterCents,
          model: creditTransactions.modelId,
        })
        .from(creditTransactions)
        .where(
          and(
            eq(creditTransactions.userId, scope.owner),
            eq(creditTransactions.billingReference, reference),
            eq(creditTransactions.type, "usage_debit"),
          ),
        )
        .limit(2);
      if (
        (row.chargedCents === 0 && debits.length !== 0) ||
        (row.chargedCents > 0 &&
          (debits.length !== 1 ||
            debits[0]?.cents !== -row.chargedCents ||
            debits[0]?.balance !== row.balanceAfter ||
            debits[0]?.model !== scope.model))
      )
        return { outcome: "conflict" as const };
    }
    return {
      outcome:
        row.state === "settled" ? ("duplicate" as const) : ("blocked" as const),
      chargedCents: row.chargedCents,
      balanceAfter: row.balanceAfter,
      reason: row.blockedReason,
    };
  }
  if (row.state !== "dispatched" && row.state !== "unknown")
    return { outcome: "not_permitted" as const };
  // Receipt key must have proven authority independent of tenant/attempt.
  // Unique constraint is the race-safe fence (also catches concurrent owners).
  const [already] = await tx
    .select({ id: holds.id })
    .from(holds)
    .where(eq(holds.receiptKey, receipt.key))
    .limit(1);
  if (already) return { outcome: "conflict" as const };
  const receiptValues = {
    receiptKey: receipt.key,
    receiptDigest: receipt.digest,
    billedMicros: receipt.billedMicros,
    receiptRecordedAt: new Date(),
    updatedAt: new Date(),
  };
  const block = async (reason: string) => {
    await tx
      .update(holds)
      .set({ ...receiptValues, state: "blocked", blockedReason: reason })
      .where(eq(holds.id, row.id));
    return { outcome: "blocked" as const, reason };
  };
  // Legacy midstream/final may have written between a staged reservation
  // and the receipt. Preserve the verified receipt as blocked, never debit again.
  if (await hasLegacyProducerDebit(tx, scope))
    return block("legacy_debit_present");
  if (receipt.billedMicros > row.maximumMicros)
    return block("receipt_exceeds_bound");
  const [account] = await tx
    .select({ carry: users.billingAccruedMicros })
    .from(users)
    .where(eq(users.id, scope.owner));
  if (!account || account.carry < 0 || account.carry >= MICROS_PER_CENT)
    return block("invalid_carry");
  const micros = account.carry + receipt.billedMicros;
  const cents = Math.floor(micros / MICROS_PER_CENT);
  const takes: LotSlice[] = [];
  if (receipt.billedMicros > 0) {
    const capacity = availableMicros(prepared.balanceCents, account.carry);
    if (capacity < BigInt(receipt.billedMicros))
      return block("insufficient_posted_balance");
    const active = await loadActive(tx, scope.owner);
    if (!active) return block("unresolved_capacity");
    // ceil(final micros/cent) backs both whole debited cents and any
    // fractional liability carried to the next ledger debit.
    const allocation = await validateHeldAllocation(
      tx,
      row,
      active,
      now,
      Math.ceil(receipt.billedMicros / MICROS_PER_CENT),
    );
    if (!allocation.ok) return block(allocation.reason);
    const otherLiability = outstandingMicros(
      active.rows.filter((r) => r.id !== row.id),
    );
    if (capacity - BigInt(receipt.billedMicros) < otherLiability)
      return block("held_account_capacity_changed");
    let remaining = cents;
    for (const slice of allocation.slices) {
      if (remaining === 0) break;
      const take = Math.min(remaining, slice.cents);
      takes.push({ id: slice.id, cents: take });
      remaining -= take;
    }
    if (remaining !== 0) return block("allocation_incomplete");
  }
  // A verified known-zero receipt incurs no liability and may release its
  // hold even after expiry. Missing/unknown receipts never enter this path.
  const [inserted] = await tx
    .insert(billingUsageEvents)
    .values({
      id: nanoid(),
      userId: scope.owner,
      reference,
      costMicros: receipt.billedMicros,
      modelId: scope.model,
    })
    .onConflictDoNothing({
      target: [billingUsageEvents.userId, billingUsageEvents.reference],
    })
    .returning({ id: billingUsageEvents.id });
  if (!inserted) return block("orphan_usage_reference");
  for (const take of takes)
    await tx
      .update(creditLots)
      .set({
        remainingCents: sql`${creditLots.remainingCents}-${take.cents}`,
      })
      .where(
        and(eq(creditLots.id, take.id), eq(creditLots.userId, scope.owner)),
      );
  const balanceAfter = prepared.balanceCents - cents;
  await tx
    .update(users)
    .set({
      creditBalanceCents: balanceAfter,
      billingAccruedMicros: micros % MICROS_PER_CENT,
    })
    .where(eq(users.id, scope.owner));
  await syncPlanPool(tx, scope.owner);
  if (cents > 0)
    await tx.insert(creditTransactions).values({
      id: nanoid(),
      userId: scope.owner,
      type: "usage_debit",
      amountCents: -cents,
      balanceAfterCents: balanceAfter,
      description: "Verified shared hold settlement",
      modelId: scope.model,
      billingReference: reference,
    });
  await tx
    .update(holds)
    .set({
      ...receiptValues,
      state: "settled",
      settledAt: new Date(),
      chargedCents: cents,
      balanceAfter,
    })
    .where(eq(holds.id, row.id));
  return { outcome: "settled" as const, chargedCents: cents, balanceAfter };
}
