import "server-only";

import { and, count, eq, gt, lte, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { db } from "@/lib/db/client";
import { creditLots, creditTransactions, users } from "@/lib/db/schema";
import {
  allocateReconciliation,
  allocateSpend,
  type CreditLotKind,
  expiryForNewLot,
  planLotExpiry,
  type SpendableLot,
  splitLegacyBalance,
} from "./credit-lot-policy";
import { resolveBillingPeriod } from "./cycle-boundaries";
import { getPlanDefinition } from "./plans";

export type LotTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface PreparedLots {
  /** Balance after reconciliation and expiry, in cents (may be negative). */
  balanceCents: number;
  expiredCents: number;
  plan: string;
  billingCycleAnchor: Date | null;
}

const KIND_LABEL: Record<CreditLotKind, string> = {
  plan: "Plan credit expired",
  free: "Free credit expired",
  gifted: "Gifted credit expired",
  purchased: "Purchased credit expired",
};

function toSpendable(row: typeof creditLots.$inferSelect): SpendableLot {
  return {
    id: row.id,
    kind: row.kind,
    remainingCents: row.remainingCents,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

async function loadActiveLots(tx: LotTx, userId: string) {
  return tx
    .select()
    .from(creditLots)
    .where(
      and(eq(creditLots.userId, userId), gt(creditLots.remainingCents, 0)),
    );
}

export async function syncPlanPool(tx: LotTx, userId: string): Promise<void> {
  const planPool = sql`coalesce((select sum(${creditLots.remainingCents}) from ${creditLots} where ${creditLots.userId} = ${userId} and ${creditLots.kind} = 'plan'), 0)::int`;
  await tx
    .update(users)
    .set({ planGrantBalanceCents: planPool })
    // Avoid creating a new MVCC row and WAL merely to repeat the same value.
    // IS DISTINCT FROM preserves exact reconciliation even for null values.
    .where(
      and(
        eq(users.id, userId),
        sql`${users.planGrantBalanceCents} is distinct from ${planPool}`,
      ),
    );
}

export function planPeriodEndFor(
  plan: string,
  anchor: Date | null,
  now: Date,
  explicitPeriodEnd?: Date | null,
): Date | null {
  if (plan === "free") return null;
  if (explicitPeriodEnd && explicitPeriodEnd.getTime() > now.getTime()) {
    return explicitPeriodEnd;
  }
  const def = getPlanDefinition(plan);
  const resolved = resolveBillingPeriod({
    cadence: def.cadence,
    billingAnchorAt: anchor ?? now,
    now,
  });
  return resolved.periodEnd;
}

async function seedLegacyLots(
  tx: LotTx,
  userId: string,
  row: {
    plan: string;
    balance: number;
    pool: number;
    anchor: Date | null;
    createdAt: Date;
  },
  now: Date,
): Promise<void> {
  const [txRows, topUps] = await Promise.all([
    tx
      .select({
        type: creditTransactions.type,
        total: sql<number>`coalesce(sum(${creditTransactions.amountCents}), 0)::int`,
      })
      .from(creditTransactions)
      .where(eq(creditTransactions.userId, userId))
      .groupBy(creditTransactions.type),
    tx
      .select({
        amountCents: creditTransactions.amountCents,
        createdAt: creditTransactions.createdAt,
      })
      .from(creditTransactions)
      .where(
        and(
          eq(creditTransactions.userId, userId),
          eq(creditTransactions.type, "topup"),
          gt(
            creditTransactions.createdAt,
            new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000),
          ),
        ),
      ),
  ]);
  const totals = new Map(txRows.map((r) => [r.type, Number(r.total) || 0]));

  const seeds = splitLegacyBalance({
    balanceCents: row.balance,
    planGrantBalanceCents: row.pool,
    isPaidPlan: row.plan !== "free",
    activeTopUps: topUps.map((r) => ({
      cents: Math.max(0, r.amountCents),
      at: r.createdAt,
    })),
    netGiftedCents: Math.max(0, totals.get("admin_adjustment") ?? 0),
    signupTrialCents: Math.max(0, totals.get("signup_trial") ?? 0),
    userCreatedAt: row.createdAt,
    planPeriodEnd: planPeriodEndFor(row.plan, row.anchor, now),
    now,
  });

  for (const seed of seeds) {
    await tx.insert(creditLots).values({
      id: nanoid(),
      userId,
      kind: seed.kind,
      originalCents: seed.cents,
      remainingCents: seed.cents,
      expiresAt: seed.expiresAt,
    });
  }
}

/**
 * Locks the user row (`FOR UPDATE`), reconciles lots with the balance
 * (one-time legacy split or drift repair), expires lots past their date,
 * and keeps `planGrantBalanceCents` in sync. Call first in every transaction
 * that reads or mutates credit.
 */
export async function prepareLots(
  tx: LotTx,
  userId: string,
  now: Date = new Date(),
): Promise<PreparedLots> {
  const [row] = await tx
    .select({
      plan: users.plan,
      balance: users.creditBalanceCents,
      pool: users.planGrantBalanceCents,
      anchor: users.billingCycleAnchor,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .for("update");
  if (!row) throw new Error(`prepareLots: user ${userId} not found`);

  let lots = await loadActiveLots(tx, userId);
  const expected = Math.max(0, row.balance);
  let sum = lots.reduce((s, l) => s + l.remainingCents, 0);

  if (sum !== expected) {
    const [history] = await tx
      .select({ n: count() })
      .from(creditLots)
      .where(eq(creditLots.userId, userId));
    if (sum < expected) {
      if ((history?.n ?? 0) === 0) {
        await seedLegacyLots(tx, userId, row, now);
      } else {
        await tx.insert(creditLots).values({
          id: nanoid(),
          userId,
          kind: "gifted",
          originalCents: expected - sum,
          remainingCents: expected - sum,
          expiresAt: expiryForNewLot("gifted", now),
        });
      }
    } else {
      const { takes } = allocateReconciliation(
        lots.map(toSpendable),
        sum - expected,
      );
      for (const t of takes) {
        await tx
          .update(creditLots)
          .set({
            remainingCents: sql`${creditLots.remainingCents} - ${t.cents}`,
          })
          .where(eq(creditLots.id, t.id));
      }
    }
    lots = await loadActiveLots(tx, userId);
    sum = lots.reduce((s, l) => s + l.remainingCents, 0);
  }

  const due = lots.filter((l) => l.expiresAt.getTime() <= now.getTime());
  let expiredCents = 0;
  let balance = row.balance;
  if (due.length > 0) {
    const byKind = new Map<CreditLotKind, number>();
    for (const lot of due) {
      byKind.set(lot.kind, (byKind.get(lot.kind) ?? 0) + lot.remainingCents);
    }
    await tx
      .update(creditLots)
      .set({ remainingCents: 0 })
      .where(
        and(
          eq(creditLots.userId, userId),
          gt(creditLots.remainingCents, 0),
          lte(creditLots.expiresAt, now),
        ),
      );
    for (const [kind, cents] of byKind) {
      expiredCents += cents;
      balance -= cents;
      await tx.insert(creditTransactions).values({
        id: nanoid(),
        userId,
        type: "grant_expiry",
        amountCents: -cents,
        balanceAfterCents: balance,
        description: KIND_LABEL[kind],
      });
    }
    await tx
      .update(users)
      .set({ creditBalanceCents: balance })
      .where(eq(users.id, userId));
  }

  await syncPlanPool(tx, userId);
  return {
    balanceCents: balance,
    expiredCents,
    plan: row.plan,
    billingCycleAnchor: row.anchor,
  };
}

/** Spends from lots in FEFO order. Returns cents not covered by any lot. */
export async function spendFromLots(
  tx: LotTx,
  userId: string,
  amountCents: number,
  now: Date = new Date(),
): Promise<number> {
  if (amountCents <= 0) return 0;
  const lots = await loadActiveLots(tx, userId);
  const { takes, overflowCents } = allocateSpend(
    lots.map(toSpendable),
    amountCents,
    now,
  );
  for (const t of takes) {
    await tx
      .update(creditLots)
      .set({ remainingCents: sql`${creditLots.remainingCents} - ${t.cents}` })
      .where(eq(creditLots.id, t.id));
  }
  await syncPlanPool(tx, userId);
  return overflowCents;
}

/**
 * Adds a lot. If the balance is negative, the new credit first pays the
 * deficit so the lots always sum to max(balance, 0).
 */
export async function addLot(
  tx: LotTx,
  userId: string,
  input: {
    kind: CreditLotKind;
    cents: number;
    balanceBeforeCents: number;
    plan: string;
    billingCycleAnchor: Date | null;
    expiresAt?: Date | null;
    billingReference?: string | null;
    now?: Date;
  },
): Promise<void> {
  const now = input.now ?? new Date();
  const deficit = Math.max(0, -input.balanceBeforeCents);
  const cents = input.cents - deficit;
  if (cents <= 0) return;

  const expiresAt =
    input.kind === "plan"
      ? planLotExpiry(
          planPeriodEndFor(
            input.plan === "free" ? "paid" : input.plan,
            input.billingCycleAnchor,
            now,
            input.expiresAt,
          ) ?? new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
        )
      : expiryForNewLot(input.kind, now);

  await tx.insert(creditLots).values({
    id: nanoid(),
    userId,
    kind: input.kind,
    originalCents: cents,
    remainingCents: cents,
    expiresAt,
    billingReference: input.billingReference ?? null,
  });
  await syncPlanPool(tx, userId);
}

/**
 * Expires every remaining plan lot (at renewal or when the plan ends).
 * Returns the balance after expiry.
 */
export async function expirePlanLots(
  tx: LotTx,
  userId: string,
  balanceCents: number,
  description: string,
): Promise<{ expiredCents: number; balanceCents: number }> {
  const lots = await tx
    .select()
    .from(creditLots)
    .where(
      and(
        eq(creditLots.userId, userId),
        eq(creditLots.kind, "plan"),
        gt(creditLots.remainingCents, 0),
      ),
    );
  const expiredCents = lots.reduce((s, l) => s + l.remainingCents, 0);
  if (expiredCents <= 0) return { expiredCents: 0, balanceCents };

  await tx
    .update(creditLots)
    .set({ remainingCents: 0 })
    .where(
      and(
        eq(creditLots.userId, userId),
        eq(creditLots.kind, "plan"),
        gt(creditLots.remainingCents, 0),
      ),
    );
  const next = balanceCents - expiredCents;
  await tx
    .update(users)
    .set({ creditBalanceCents: next, planGrantBalanceCents: 0 })
    .where(eq(users.id, userId));
  await tx.insert(creditTransactions).values({
    id: nanoid(),
    userId,
    type: "grant_expiry",
    amountCents: -expiredCents,
    balanceAfterCents: next,
    description,
  });
  return { expiredCents, balanceCents: next };
}

export interface LotSummary {
  kind: CreditLotKind;
  remainingCents: number;
  /** Soonest expiry among the active lots of this kind. */
  expiresAt: Date;
}

/** Active, unexpired lots grouped by kind (read-only, no reconciliation). */
export async function summarizeLots(
  dbOrTx: Pick<LotTx, "select">,
  userId: string,
  now: Date = new Date(),
): Promise<LotSummary[]> {
  const rows = await dbOrTx
    .select()
    .from(creditLots)
    .where(
      and(
        eq(creditLots.userId, userId),
        gt(creditLots.remainingCents, 0),
        gt(creditLots.expiresAt, now),
      ),
    );
  const byKind = new Map<CreditLotKind, LotSummary>();
  for (const r of rows) {
    const cur = byKind.get(r.kind);
    if (!cur) {
      byKind.set(r.kind, {
        kind: r.kind,
        remainingCents: r.remainingCents,
        expiresAt: r.expiresAt,
      });
    } else {
      cur.remainingCents += r.remainingCents;
      if (r.expiresAt < cur.expiresAt) cur.expiresAt = r.expiresAt;
    }
  }
  return [...byKind.values()];
}
