import "server-only";

import { and, eq, gte, isNull, lt, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { billingUsageEvents, creditTransactions, users } from "@/lib/db/schema";
import { lotKindForTransaction } from "./credit-lot-policy";
import {
  assertNoActiveSharedCreditHoldTx,
  assertLegacyMainStepFamilyUnclaimedTx,
  assertLegacyImageReferenceUnclaimedTx,
  sharedCreditHoldAuthorityReady,
} from "./shared-credit-hold-authority";
import {
  addLot,
  expirePlanLots,
  prepareLots,
  spendFromLots,
  summarizeLots,
} from "./credit-lots";
import {
  type EntryWindowMode,
  getPlanDefinition,
  type PlanId,
  type UsageWindowTotals,
} from "./plans";

export interface UserBillingState {
  plan: PlanId;
  creditBalanceCents: number;
  planGrantBalanceCents: number;
  billingCycleAnchor: Date | null;
  billingCustomerCode: string | null;
  billingSubscriptionCode: string | null;
}

export async function getUserBillingState(
  userId: string,
  opts?: { isAdmin?: boolean; skipAutoRevert?: boolean },
): Promise<UserBillingState | null> {
  const selection = {
    plan: users.plan,
    creditBalanceCents: users.creditBalanceCents,
    planGrantBalanceCents: users.planGrantBalanceCents,
    billingCycleAnchor: users.billingCycleAnchor,
    billingCustomerCode: users.billingCustomerCode,
    billingSubscriptionCode: users.billingSubscriptionCode,
    isAdmin: users.isAdmin,
  };
  let [row] = await db
    .select(selection)
    .from(users)
    .where(eq(users.id, userId));
  if (!row) return null;

  const { shouldAutoRevertToFree } = await import("@/lib/billing/plans");
  if (
    !opts?.skipAutoRevert &&
    !opts?.isAdmin &&
    !row.isAdmin &&
    shouldAutoRevertToFree(row.plan, row.billingCycleAnchor)
  ) {
    const result = await db.transaction(async (tx) => {
      // Charge fulfillment locks the same user row. Recheck the current
      // entitlement under that lock before expiring any grant.
      const [current] = await tx
        .select(selection)
        .from(users)
        .where(eq(users.id, userId))
        .for("update");
      if (!current) return null;
      if (
        current.isAdmin ||
        !shouldAutoRevertToFree(current.plan, current.billingCycleAnchor)
      ) {
        return current;
      }

      const prepared = await prepareLots(tx, userId);
      await expirePlanLots(
        tx,
        userId,
        prepared.balanceCents,
        "Subscription ended - unused plan credit expired",
      );
      const [updated] = await tx
        .update(users)
        .set({
          plan: "free",
          planGrantBalanceCents: 0,
          billingSubscriptionCode: null,
          billingCycleAnchor: null,
          billingAnchorAt: new Date(),
          currentPeriodStart: null,
          currentPeriodEnd: null,
          subscriptionStatus: null,
          cancelAtPeriodEnd: false,
        })
        .where(eq(users.id, userId))
        .returning(selection);
      return updated;
    });
    if (!result) return null;
    row = result;
  }

  const { normalizePlanId } = await import("@/lib/billing/plans");

  return {
    plan: normalizePlanId(row.plan) ?? "free",
    creditBalanceCents: row.creditBalanceCents,
    planGrantBalanceCents: row.planGrantBalanceCents,
    billingCycleAnchor: row.billingCycleAnchor,
    billingCustomerCode: row.billingCustomerCode,
    billingSubscriptionCode: row.billingSubscriptionCode,
  };
}

/**
 * Removes unspent subscription-grant credit when a plan ends (owner
 * 2026-09-15: "user credit expires along with the subscription").
 * Uses expiredGrantCentsOnPlanEnd policy; writes a grant_expiry ledger
 * row for auditability; zeroes the pool. Paid top-up credit survives.
 */
export async function expireGrantPoolOnPlanEnd(
  userId: string,
): Promise<{ expiredCents: number; balanceAfterCents: number }> {
  return db.transaction(async (tx) => {
    const prepared = await prepareLots(tx, userId);
    const ended = await expirePlanLots(
      tx,
      userId,
      prepared.balanceCents,
      "Subscription ended - unused plan credit expired",
    );
    return {
      expiredCents: ended.expiredCents,
      balanceAfterCents: ended.balanceCents,
    };
  });
}

/**
 * OWN plan-expiry enforcement, independent of webhook delivery:
 * reads the billing state, and if the paid plan's last renewal
 * (`billingCycleAnchor`, refreshed by every successful subscription charge)
 * is older than 1 calendar month (`addOneCalendarMonth`), downgrades the
 * user to Free right here, clears stale subscription/anchor fields, expires
 * unused subscription-grant credit, and expires any top-ups older than 90 days.
 */
export async function enforcePlanExpiry(
  userId: string,
  opts: { isAdmin?: boolean } = {},
): Promise<UserBillingState | null> {
  // Always enforce 90-day top-up expiry before any billing decision
  await expireStaleTopUps(userId);
  return getUserBillingState(userId, { isAdmin: opts.isAdmin });
}

export type CreditTransactionType =
  | "signup_trial"
  | "subscription_grant"
  | "topup"
  | "usage_debit"
  | "refund"
  | "admin_adjustment"
  | "grant_expiry";

interface LedgerEntryOptions {
  description?: string;
  modelId?: string;
  billingReference?: string;
}

/**
 * Atomically adjusts a user's creditBalanceCents and writes a matching
 * ledger row. `amountCents` may be positive (grant/topup/refund) or
 * negative (usage_debit). Returns the resulting balance.
 */
async function applyLedgerEntry(
  userId: string,
  amountCents: number,
  type: CreditTransactionType,
  opts: LedgerEntryOptions = {},
): Promise<number> {
  return db.transaction(async (tx) => {
    // Lots are the source of truth for expiry and FEFO spend order.
    const prepared = await prepareLots(tx, userId);
    if (amountCents < 0) {
      if (sharedCreditHoldAuthorityReady())
        await assertNoActiveSharedCreditHoldTx(tx, userId);
      await spendFromLots(tx, userId, -amountCents);
    } else {
      const kind = lotKindForTransaction(type);
      if (kind) {
        await addLot(tx, userId, {
          kind,
          cents: amountCents,
          balanceBeforeCents: prepared.balanceCents,
          plan: prepared.plan,
          billingCycleAnchor: prepared.billingCycleAnchor,
          billingReference: opts.billingReference,
        });
      }
    }

    const [updated] = await tx
      .update(users)
      .set({
        creditBalanceCents: sql`${users.creditBalanceCents} + ${amountCents}`,
      })
      .where(eq(users.id, userId))
      .returning({ creditBalanceCents: users.creditBalanceCents });

    if (!updated) {
      throw new Error(`applyLedgerEntry: user ${userId} not found`);
    }

    await tx.insert(creditTransactions).values({
      id: nanoid(),
      userId,
      type,
      amountCents,
      balanceAfterCents: updated.creditBalanceCents,
      description: opts.description ?? null,
      modelId: opts.modelId ?? null,
      billingReference: opts.billingReference ?? null,
    });

    return updated.creditBalanceCents;
  });
}

// Heartbeat is emitted every 30s during active turns; 2 minutes is 4 missed heartbeats.
const BILLING_TURN_LOCK_STALE_MS = 2 * 60 * 1000;

export interface UserEntryWindowModeState {
  mode: EntryWindowMode;
  lockedAnchorIso: string | null;
}

export type UserGoatWindowModeState = UserEntryWindowModeState;

export async function getUserEntryWindowModeState(
  userId: string,
): Promise<UserEntryWindowModeState> {
  try {
    const { platformSettings } = await import("@/lib/db/schema");
    const [entryRow] = await db
      .select({
        titleModelId: platformSettings.titleModelId,
        disabledReason: platformSettings.disabledReason,
      })
      .from(platformSettings)
      .where(eq(platformSettings.id, `entry_window_mode:${userId}`))
      .limit(1);

    const row =
      entryRow ??
      (
        await db
          .select({
            titleModelId: platformSettings.titleModelId,
            disabledReason: platformSettings.disabledReason,
          })
          .from(platformSettings)
          .where(eq(platformSettings.id, `goat_window_mode:${userId}`))
          .limit(1)
      )[0];

    return {
      mode: row?.titleModelId === "fixed" ? "fixed" : "rolling",
      lockedAnchorIso: row?.disabledReason ?? null,
    };
  } catch {
    return { mode: "rolling", lockedAnchorIso: null };
  }
}

export const getUserGoatWindowModeState = getUserEntryWindowModeState;

export async function getUserEntryWindowMode(
  userId: string,
): Promise<EntryWindowMode> {
  const state = await getUserEntryWindowModeState(userId);
  return state.mode;
}

export const getUserGoatWindowMode = getUserEntryWindowMode;

/**
 * Sets or locks the user's Entry window mode ("rolling" vs "fixed").
 *
 * Permanent 1-month cycle lock policy:
 * Once a user is in an active 1-month Entry subscription cycle (`plan === "entry"`
 * and `billingCycleAnchor` not yet expired) and their mode is locked to that
 * `billingCycleAnchor`, the mode CANNOT be changed mid-cycle! It can only be
 * updated when a new subscription cycle starts (a new `billingCycleAnchor` is
 * passed on renewal/purchase) or when the user is not in an active locked cycle.
 */
export async function setUserEntryWindowMode(
  userId: string,
  mode: EntryWindowMode,
  billingCycleAnchor?: Date | null,
): Promise<{ applied: boolean; mode: EntryWindowMode }> {
  const { platformSettings } = await import("@/lib/db/schema");
  const { shouldAutoRevertToFree } = await import("@/lib/billing/plans");

  const [billingState, currentModeState] = await Promise.all([
    getUserBillingState(userId),
    getUserEntryWindowModeState(userId),
  ]);

  const activeEntryCycle =
    billingState?.plan === "entry" &&
    billingState.billingCycleAnchor !== null &&
    !shouldAutoRevertToFree("entry", billingState.billingCycleAnchor);

  const activeAnchorIso = billingState?.billingCycleAnchor
    ? billingState.billingCycleAnchor.toISOString()
    : null;
  const incomingAnchorIso = billingCycleAnchor
    ? billingCycleAnchor.toISOString()
    : null;

  // If the user is already in an active Entry cycle and their mode is already
  // locked to this cycle's anchor, reject any attempt to flip the mode mid-cycle
  // (unless a brand-new cycle anchor is being granted on renewal).
  if (
    activeEntryCycle &&
    currentModeState.lockedAnchorIso !== null &&
    currentModeState.lockedAnchorIso === activeAnchorIso &&
    incomingAnchorIso === null
  ) {
    return { applied: false, mode: currentModeState.mode };
  }

  const anchorIsoToLock = incomingAnchorIso ?? activeAnchorIso;

  await db
    .insert(platformSettings)
    .values({
      id: `entry_window_mode:${userId}`,
      titleModelId: mode,
      disabledReason: anchorIsoToLock,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: platformSettings.id,
      set: {
        titleModelId: mode,
        disabledReason: anchorIsoToLock,
        updatedAt: new Date(),
      },
    });

  return { applied: true, mode };
}

export const setUserGoatWindowMode = setUserEntryWindowMode;

export async function getUsageWindowTotals(
  userId: string,
): Promise<UsageWindowTotals> {
  return computeUsageWindowTotals(userId);
}

/** Presentation only: the billing page already has the exact plan and anchor
 * from its owner-locked receipt. Do not reload a possibly newer pass for
 * window boundaries. Posted usage itself remains a separate observation. */
export async function getUsageWindowTotalsForBillingDisplay(
  userId: string,
  receipt: Pick<UserBillingState, "plan" | "billingCycleAnchor">,
): Promise<UsageWindowTotals> {
  return computeUsageWindowTotals(userId, receipt);
}

async function computeUsageWindowTotals(
  userId: string,
  receipt?: Pick<UserBillingState, "plan" | "billingCycleAnchor">,
): Promise<UsageWindowTotals> {
  const now = Date.now();
  const mode = await getUserEntryWindowMode(userId);
  const {
    computeFixedWindowBoundaries,
    computeRollingWindowBoundaries,
    subtractOneCalendarMonth,
  } = await import("@/lib/billing/plans");
  const { rollingPlanResetTimestamp, passResetReporting } =
    await import("./window-reset-reporting");

  const state =
    receipt ??
    (
      await db
        .select({
          billingCycleAnchor: users.billingCycleAnchor,
          plan: users.plan,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1)
    )[0];

  const plan = getPlanDefinition(state?.plan);

  // Never fall back to users.createdAt (which would sum lifetime spend if
  // billingCycleAnchor is null). Bound fallback to 1 calendar month ago.
  const oneMonthAgoMs = subtractOneCalendarMonth(now).getTime();
  const billingCycleAnchor = state?.billingCycleAnchor ?? null;
  const rawAnchorMs = billingCycleAnchor?.getTime() ?? oneMonthAgoMs;
  const anchorMs = Math.max(rawAnchorMs, oneMonthAgoMs);

  let cutoff5hIso: string;
  let cutoff7dIso: string;
  let cutoff30d: Date;
  let resetsAt5h: string | null = null;
  let resetsAt7d: string | null = null;
  let cutoff5hMs = 0;
  let cutoff7dMs = 0;

  if (mode === "fixed") {
    const boundaries = computeFixedWindowBoundaries(anchorMs, now);
    cutoff5hIso = new Date(boundaries.cycleStart5hMs).toISOString();
    cutoff7dIso = new Date(boundaries.cycleStart7dMs).toISOString();
    cutoff30d = new Date(boundaries.cycleStart30dMs);
    resetsAt5h = boundaries.resetsAt5h;
    resetsAt7d = boundaries.resetsAt7d;
  } else {
    // Rolling / sliding 5h and 7d sub-windows; bounded by the 1-month subscription
    // cycle anchor so a new subscription cycle resets all allowances to 100%.
    const boundaries = computeRollingWindowBoundaries(anchorMs, now);
    cutoff5hMs = boundaries.cutoff5hMs;
    cutoff7dMs = boundaries.cutoff7dMs;
    cutoff5hIso = new Date(cutoff5hMs).toISOString();
    cutoff7dIso = new Date(cutoff7dMs).toISOString();
    cutoff30d = new Date(boundaries.cutoff30dMs);
  }

  const [row] = await db
    .select({
      last5HoursCents: sql<number>`coalesce(sum(case when ${creditTransactions.createdAt} >= ${cutoff5hIso}::timestamptz then -${creditTransactions.amountCents} else 0 end), 0)::int`,
      last7DaysCents: sql<number>`coalesce(sum(case when ${creditTransactions.createdAt} >= ${cutoff7dIso}::timestamptz then -${creditTransactions.amountCents} else 0 end), 0)::int`,
      last30DaysCents: sql<number>`coalesce(sum(-${creditTransactions.amountCents}), 0)::int`,
    })
    .from(creditTransactions)
    .where(
      and(
        eq(creditTransactions.userId, userId),
        eq(creditTransactions.type, "usage_debit"),
        gte(creditTransactions.createdAt, cutoff30d),
      ),
    );

  const last5HoursCents = row?.last5HoursCents ?? 0;
  const last7DaysCents = row?.last7DaysCents ?? 0;
  const last30DaysCents = row?.last30DaysCents ?? 0;

  if (mode !== "fixed" && plan.usageWindows) {
    const { asc } = await import("drizzle-orm");

    if (last5HoursCents > 0) {
      const txs5h = await db
        .select({
          createdAt: creditTransactions.createdAt,
          amountCents: creditTransactions.amountCents,
        })
        .from(creditTransactions)
        .where(
          and(
            eq(creditTransactions.userId, userId),
            eq(creditTransactions.type, "usage_debit"),
            gte(creditTransactions.createdAt, new Date(cutoff5hMs)),
          ),
        )
        .orderBy(asc(creditTransactions.createdAt));

      resetsAt5h = rollingPlanResetTimestamp(
        plan,
        "fiveHour",
        txs5h,
        last5HoursCents,
      );
    }

    if (last7DaysCents > 0) {
      const txs7d = await db
        .select({
          createdAt: creditTransactions.createdAt,
          amountCents: creditTransactions.amountCents,
        })
        .from(creditTransactions)
        .where(
          and(
            eq(creditTransactions.userId, userId),
            eq(creditTransactions.type, "usage_debit"),
            gte(creditTransactions.createdAt, new Date(cutoff7dMs)),
          ),
        )
        .orderBy(asc(creditTransactions.createdAt));

      resetsAt7d = rollingPlanResetTimestamp(
        plan,
        "weekly",
        txs7d,
        last7DaysCents,
      );
    }
  }

  return {
    last5HoursCents,
    last7DaysCents,
    last30DaysCents,
    mode,
    ...passResetReporting(
      plan,
      billingCycleAnchor,
      { resetsAt5h, resetsAt7d },
      now,
    ),
  };
}

export async function claimUserBillingTurn(
  userId: string,
  workflowRunId: string,
): Promise<boolean> {
  const now = new Date();
  const staleThreshold = new Date(Date.now() - BILLING_TURN_LOCK_STALE_MS);

  // 1. Fast path: claim if unheld, self-owned, or older than stale threshold
  const [updated] = await db
    .update(users)
    .set({
      activeBillingRunId: workflowRunId,
      activeBillingRunClaimedAt: now,
    })
    .where(
      and(
        eq(users.id, userId),
        or(
          isNull(users.activeBillingRunId),
          eq(users.activeBillingRunId, workflowRunId),
          isNull(users.activeBillingRunClaimedAt),
          lt(users.activeBillingRunClaimedAt, staleThreshold),
        ),
      ),
    )
    .returning({ id: users.id });

  if (updated) {
    return true;
  }

  // 2. Slow path: check if the holding run is actually still alive.
  // If the run reached a terminal state (completed/failed/cancelled) or does not exist,
  // we immediately steal the lease rather than waiting for staleThreshold.
  try {
    const [userRow] = await db
      .select({
        activeBillingRunId: users.activeBillingRunId,
        activeBillingRunClaimedAt: users.activeBillingRunClaimedAt,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!userRow?.activeBillingRunId) {
      const [retryClaim] = await db
        .update(users)
        .set({
          activeBillingRunId: workflowRunId,
          activeBillingRunClaimedAt: now,
        })
        .where(and(eq(users.id, userId), isNull(users.activeBillingRunId)))
        .returning({ id: users.id });
      return Boolean(retryClaim);
    }

    if (userRow.activeBillingRunId === workflowRunId) {
      return true;
    }

    const { verifyRunState } = await import("@/lib/workflow-run-recovery");
    const outcome = await verifyRunState(userRow.activeBillingRunId);
    if (outcome === "gone") {
      const [stolen] = await db
        .update(users)
        .set({
          activeBillingRunId: workflowRunId,
          activeBillingRunClaimedAt: now,
        })
        .where(
          and(
            eq(users.id, userId),
            eq(users.activeBillingRunId, userRow.activeBillingRunId),
          ),
        )
        .returning({ id: users.id });
      if (stolen) {
        return true;
      }
    }
  } catch (err) {
    console.error("[billing] Failed to verify activeBillingRunId state:", err);
  }

  return false;
}

/**
 * Releases the billing-turn slot, but only if `workflowRunId` is still
 * the current holder -- so a slow/stale release from an already-aborted
 * run can never clobber a newer run's active lock.
 */
/** Refreshes the active billing lease during long model/tool steps. */
export async function heartbeatUserBillingTurn(
  userId: string,
  workflowRunId: string,
): Promise<boolean> {
  const [updated] = await db
    .update(users)
    .set({ activeBillingRunClaimedAt: new Date() })
    .where(
      and(eq(users.id, userId), eq(users.activeBillingRunId, workflowRunId)),
    )
    .returning({ id: users.id });
  return Boolean(updated);
}

export async function releaseUserBillingTurn(
  userId: string,
  workflowRunId: string,
): Promise<void> {
  await db
    .update(users)
    .set({ activeBillingRunId: null, activeBillingRunClaimedAt: null })
    .where(
      and(eq(users.id, userId), eq(users.activeBillingRunId, workflowRunId)),
    );
}

export async function creditAccount(
  userId: string,
  amountCents: number,
  type: Exclude<CreditTransactionType, "usage_debit">,
  opts: LedgerEntryOptions = {},
): Promise<number> {
  if (amountCents <= 0) {
    throw new Error("creditAccount: amountCents must be positive");
  }
  return applyLedgerEntry(userId, amountCents, type, opts);
}

/**
 * Admin-only manual decrease -- e.g. clawing back unused credit when an
 * admin downgrades a comped account. `amountCents` must be positive (the
 * function negates it internally) and is capped at the user's current
 * balance so this can never push a user into negative credit -- if the
 * requested amount is more than they have, it just zeroes the balance.
 * Returns the resulting balance.
 */
export async function debitAccountAdmin(
  userId: string,
  amountCents: number,
  opts: LedgerEntryOptions = {},
): Promise<number> {
  if (amountCents <= 0) {
    throw new Error("debitAccountAdmin: amountCents must be positive");
  }

  const state = await getUserBillingState(userId);
  if (!state) {
    throw new Error(`debitAccountAdmin: user ${userId} not found`);
  }

  const cappedAmountCents = Math.min(amountCents, state.creditBalanceCents);
  if (cappedAmountCents <= 0) {
    return state.creditBalanceCents;
  }

  return applyLedgerEntry(userId, -cappedAmountCents, "admin_adjustment", opts);
}

/**
 * Persists and settles one model-usage event exactly once.
 *
 * `reference` must be stable across Workflow SDK retries/replays. The event
 * row is inserted in the same transaction as the persistent sub-cent carry,
 * balance update, and credit ledger row. A replay therefore returns the
 * already-applied result instead of charging twice, while a crash before the
 * transaction commits leaves the whole operation safe to retry.
 */
export async function recordBillableUsage(
  userId: string,
  costUsd: number,
  opts: LedgerEntryOptions & {
    billingReference: string;
    /** Server-owned decimal quote captured at admission, carried into retries. */
    modelCreditQuote?: string;
  },
): Promise<{ balanceCents: number; chargedCents: number; duplicate: boolean }> {
  if (!Number.isFinite(costUsd) || costUsd <= 0) {
    return {
      balanceCents:
        (await getUserBillingState(userId))?.creditBalanceCents ?? 0,
      chargedCents: 0,
      duplicate: false,
    };
  }

  let effectiveCostUsd = costUsd;
  if (opts.modelCreditQuote !== undefined) {
    const { computeBilledCostUsd, parseQuotedModelCreditMultiplier } =
      await import("./model-deals");
    effectiveCostUsd = computeBilledCostUsd(
      costUsd,
      parseQuotedModelCreditMultiplier(opts.modelCreditQuote),
    );
  } else if (opts.modelId) {
    // An older deferred debit cannot acquire a newly introduced tariff.
    const [
      { getModelDealsConfig },
      { computeBilledCostUsd, resolveLegacyModelDealRule },
    ] = await Promise.all([
      import("./model-deals-store"),
      import("./model-deals"),
    ]);
    const [userRow] = await db
      .select({ plan: users.plan })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const rule = resolveLegacyModelDealRule(
      opts.modelId,
      userRow?.plan,
      await getModelDealsConfig(),
    );
    effectiveCostUsd = computeBilledCostUsd(costUsd, rule.stretchMultiplier);
  }

  if (effectiveCostUsd <= 0) {
    const [existing] = await db
      .select({ balance: users.creditBalanceCents })
      .from(users)
      .where(eq(users.id, userId));
    return {
      balanceCents: existing?.balance ?? 0,
      chargedCents: 0,
      duplicate: false,
    };
  }

  const costMicros = Math.max(1, Math.round(effectiveCostUsd * 1_000_000));
  if (!Number.isSafeInteger(costMicros) || costMicros > 2_147_483_647) {
    throw new Error("Billable usage exceeds the ledger event range");
  }
  const result = await db.transaction(async (tx) => {
    // Lock the user row before touching billing_usage_events so parallel
    // charges cannot deadlock upgrading a shared FK lock.
    await prepareLots(tx, userId);
    // Hard-off: current legacy billing is unchanged. Future coordinated
    // cutover must retain deferred evidence rather than charge this family twice.
    if (sharedCreditHoldAuthorityReady()) {
      await assertLegacyMainStepFamilyUnclaimedTx(
        tx,
        userId,
        opts.billingReference,
      );
      await assertLegacyImageReferenceUnclaimedTx(
        tx,
        userId,
        opts.billingReference,
      );
    }
    const [inserted] = await tx
      .insert(billingUsageEvents)
      .values({
        id: nanoid(),
        userId,
        reference: opts.billingReference,
        costMicros,
        modelId: opts.modelId ?? null,
      })
      .onConflictDoNothing({
        target: [billingUsageEvents.userId, billingUsageEvents.reference],
      })
      .returning({ id: billingUsageEvents.id });

    if (!inserted) {
      // Modern admitted debits carry an immutable quoted tariff. A
      // canonical reference identifies one debit portion, not a mutable
      // cumulative total (midstream and final use separate references).
      // Preserve legacy no-quote replay behavior: its historical tariff
      // may be resolved using a changed plan tier after pass expiry.
      if (opts.modelCreditQuote !== undefined) {
        const [posted] = await tx
          .select({
            cost: billingUsageEvents.costMicros,
            model: billingUsageEvents.modelId,
          })
          .from(billingUsageEvents)
          .where(
            and(
              eq(billingUsageEvents.userId, userId),
              eq(billingUsageEvents.reference, opts.billingReference),
            ),
          )
          .limit(1);
        if (
          !posted ||
          posted.cost !== costMicros ||
          posted.model !== (opts.modelId ?? null)
        )
          throw new Error("Quoted usage debit requires receipt reconciliation");
      }
      const [existing] = await tx
        .select({ balance: users.creditBalanceCents })
        .from(users)
        .where(eq(users.id, userId));
      return {
        balanceCents: existing?.balance ?? 0,
        chargedCents: 0,
        duplicate: true,
      };
    }

    // A different producer/reference must not consume held cents or
    // fractional carry. A duplicate already returned above; a new event
    // rolls back atomically on rejection.
    if (sharedCreditHoldAuthorityReady())
      await assertNoActiveSharedCreditHoldTx(tx, userId);

    const [current] = await tx
      .select({
        balance: users.creditBalanceCents,
        accruedMicros: users.billingAccruedMicros,
      })
      .from(users)
      .where(eq(users.id, userId));
    if (!current)
      throw new Error(`recordBillableUsage: user ${userId} not found`);

    const totalMicros = current.accruedMicros + costMicros;
    const chargedCents = Math.floor(totalMicros / 10_000);
    const remainderMicros = totalMicros % 10_000;
    if (chargedCents > 0) {
      await spendFromLots(tx, userId, chargedCents);
    }
    const nextBalance = current.balance - chargedCents;

    const [updated] = await tx
      .update(users)
      .set({
        billingAccruedMicros: remainderMicros,
        creditBalanceCents: nextBalance,
      })
      .where(eq(users.id, userId))
      .returning({ creditBalanceCents: users.creditBalanceCents });
    if (!updated)
      throw new Error(`recordBillableUsage: user ${userId} disappeared`);

    if (chargedCents > 0) {
      await tx.insert(creditTransactions).values({
        id: nanoid(),
        userId,
        type: "usage_debit",
        amountCents: -chargedCents,
        balanceAfterCents: updated.creditBalanceCents,
        description: opts.description ?? "Model usage",
        modelId: opts.modelId ?? null,
        billingReference: opts.billingReference,
      });
    }

    return {
      balanceCents: updated.creditBalanceCents,
      chargedCents,
      duplicate: false,
    };
  });

  if (!result.duplicate && result.chargedCents > 0) {
    const { maybeNotifyCreditUsageStage } = await import("./credit-alerts");
    void maybeNotifyCreditUsageStage(userId, result.balanceCents);
  }

  return result;
}

/** Debits usage cost from a user's balance. Never blocks/throws on insufficient balance -- the balance is simply allowed to go negative; enforcement (hard-block for free, soft-cutoff for paid) happens at turn-start, not here. */
export async function debitUsage(
  userId: string,
  costCents: number,
  opts: LedgerEntryOptions = {},
): Promise<number> {
  if (costCents <= 0) {
    return (await getUserBillingState(userId))?.creditBalanceCents ?? 0;
  }
  return applyLedgerEntry(userId, -costCents, "usage_debit", opts);
}

/** Applies a plan's renewal credit grant and resets the billing cycle anchor to now. */
export async function grantSubscriptionRenewal(
  userId: string,
  planId: PlanId,
  billingReference?: string,
): Promise<number> {
  const plan = getPlanDefinition(planId);
  const balance = await db.transaction(async (tx) => {
    const newAnchor = new Date();
    const prepared = await prepareLots(tx, userId);
    const ended = await expirePlanLots(
      tx,
      userId,
      prepared.balanceCents,
      "Previous plan credit expired at renewal",
    );
    await addLot(tx, userId, {
      kind: "plan",
      cents: plan.creditGrantCents,
      balanceBeforeCents: ended.balanceCents,
      plan: planId,
      billingCycleAnchor: newAnchor,
      billingReference,
    });
    const [updated] = await tx
      .update(users)
      .set({
        plan: planId,
        billingCycleAnchor: newAnchor,
        creditBalanceCents: sql`${users.creditBalanceCents} + ${plan.creditGrantCents}`,
      })
      .where(eq(users.id, userId))
      .returning({ creditBalanceCents: users.creditBalanceCents });

    if (!updated) {
      throw new Error(`grantSubscriptionRenewal: user ${userId} not found`);
    }

    await tx.insert(creditTransactions).values({
      id: nanoid(),
      userId,
      type: "subscription_grant",
      amountCents: plan.creditGrantCents,
      balanceAfterCents: updated.creditBalanceCents,
      description: `${plan.name} plan renewal`,
      billingReference: billingReference ?? null,
    });

    return updated.creditBalanceCents;
  });

  return balance;
}

/** $1 = $1 one-off top-up, independent of plan. */
export async function applyTopup(
  userId: string,
  amountCents: number,
  billingReference: string,
): Promise<number> {
  return creditAccount(userId, amountCents, "topup", {
    description: "Wallet top-up",
    billingReference,
  });
}

export async function setBillingCustomerCode(
  userId: string,
  customerCode: string,
): Promise<void> {
  await db
    .update(users)
    .set({ billingCustomerCode: customerCode })
    .where(eq(users.id, userId));
}

export async function setBillingSubscriptionCode(
  userId: string,
  subscriptionCode: string,
): Promise<void> {
  await db
    .update(users)
    .set({ billingSubscriptionCode: subscriptionCode })
    .where(eq(users.id, userId));
}

/**
 * Syncs which plan a subscription is on after an in-place plan change
 * (PATCH /v1/subscriptions, see bachs.ts updateSubscription).
 *
 * Deliberately does NOT grant credit and does NOT touch
 * billingCycleAnchor:
 * - credit comes from the charge itself (collection.succeeded), so a
 *   renewal that really happened grants on its own;
 * - a DOWNGRADE produces no charge at all, and inventing a grant here
 *   would hand out a month of credit nobody paid for;
 * - refreshing the anchor without money changing hands would also hold
 *   expiry enforcement off for another 35 days on a plan the user may
 *   have just left.
 */
export async function syncSubscriptionPlan(
  userId: string,
  planId: PlanId | "goat",
  subscriptionCode: string,
): Promise<void> {
  const { normalizePlanId } = await import("@/lib/billing/plans");
  const normalizedPlan = normalizePlanId(planId) ?? "free";
  await db
    .update(users)
    .set({ plan: normalizedPlan, billingSubscriptionCode: subscriptionCode })
    .where(eq(users.id, userId));
}

export async function findUserIdByBillingCustomerCode(
  customerCode: string,
): Promise<string | null> {
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.billingCustomerCode, customerCode));
  return row?.id ?? null;
}

/**
 * End-of-subscription downgrade (subscription.disable webhook).
 *
 * Owner report 2026-09-15: "after one month user account doesn't go
 * back to free" -- the webhook only handled charge.success and
 * subscription.create, so when a Paystack subscription ended (user
 * cancels, or Paystack gives up after failed renewal charges), the
 * users.plan column kept its paid value forever: full model access
 * with no one paying.
 *
 * Guard: only downgrade when the DISABLED subscription_code matches
 * the one currently stored on the user. Paystack sends subscription
 * .disable for every ended subscription -- including a previous one
 * after the user has re-subscribed on a new code -- and that must
 * never kick them off their active plan.
 *
 * Balance is deliberately left untouched: credit is prepaid value
 * ($1 = $1), so a lapsed subscriber keeps whatever wallet balance
 * they've already paid for; only plan perks (model access + future
 * monthly grants) revert to Free.
 */
export async function downgradeToFreeOnSubscriptionEnd(
  _customerCode: string,
  subscriptionCode: string,
  opts?: { markCanceled?: boolean },
): Promise<{ downgraded: boolean; userId?: string }> {
  if (!subscriptionCode) return { downgraded: false };
  const { shouldDowngradeOnSubscriptionDisable } =
    await import("@/lib/billing/plans");
  return db.transaction(async (tx) => {
    // A customer may have an old and a replacement pass. Match the exact
    // subscription and lock before reading plan/grant state. PG rechecks the
    // predicate after concurrent charge fulfillment releases this row lock.
    const rows = await tx
      .select({
        id: users.id,
        plan: users.plan,
        billingSubscriptionCode: users.billingSubscriptionCode,
      })
      .from(users)
      .where(eq(users.billingSubscriptionCode, subscriptionCode))
      .limit(2)
      .for("update");
    if (rows.length !== 1) return { downgraded: false };
    const row = rows[0]!;
    if (
      !shouldDowngradeOnSubscriptionDisable(
        row.plan,
        row.billingSubscriptionCode,
        subscriptionCode,
      )
    ) {
      return { downgraded: false, userId: row.id };
    }
    const prepared = await prepareLots(tx, row.id);
    await expirePlanLots(
      tx,
      row.id,
      prepared.balanceCents,
      "Subscription ended - unused plan credit expired",
    );
    await tx
      .update(users)
      .set({
        plan: "free",
        billingSubscriptionCode: null,
        billingCycleAnchor: null,
        billingAnchorAt: new Date(),
        currentPeriodStart: null,
        currentPeriodEnd: null,
        planGrantBalanceCents: 0,
        subscriptionStatus: opts?.markCanceled ? "canceled" : null,
        cancelAtPeriodEnd: false,
      })
      .where(eq(users.id, row.id));
    return { downgraded: true, userId: row.id };
  });
}

/**
 * Expires every credit lot past its date (free 30 days, gifted and purchased
 * 90 days, plan credit at the end of its billing cycle) and records one
 * `grant_expiry` ledger entry per kind.
 */
export async function expireStaleTopUps(
  userId: string,
): Promise<{ expiredCents: number }> {
  return db.transaction(async (tx) => {
    const prepared = await prepareLots(tx, userId);
    return { expiredCents: prepared.expiredCents };
  });
}

/**
 * Active, unspent purchased credit and the date the soonest purchased lot
 * expires.
 */
export async function getUserTopUpBalance(userId: string): Promise<{
  balanceCents: number;
  expiresAt: string | null;
}> {
  const breakdown = await getUserCreditBreakdown(userId);
  return {
    balanceCents: breakdown.purchasedCreditCents,
    expiresAt: breakdown.purchasedExpiresAt,
  };
}

export interface UserCreditBreakdown {
  totalBalanceCents: number;
  planCreditCents: number;
  freeCreditCents: number;
  giftedCreditCents: number;
  purchasedCreditCents: number;
  planExpiresAt: string | null;
  freeExpiresAt: string | null;
  giftedExpiresAt: string | null;
  purchasedExpiresAt: string | null;
}

const EMPTY_BREAKDOWN: UserCreditBreakdown = {
  totalBalanceCents: 0,
  planCreditCents: 0,
  freeCreditCents: 0,
  giftedCreditCents: 0,
  purchasedCreditCents: 0,
  planExpiresAt: null,
  freeExpiresAt: null,
  giftedExpiresAt: null,
  purchasedExpiresAt: null,
};

/**
 * Splits a user's balance by credit lot kind. Every lot carries its own
 * expiry; usage spends the soonest-expiring lot first (FEFO). Reading
 * reconciles lots and expires any that are past their date.
 */
export async function getUserCreditBreakdown(
  userId: string,
  opts: { isAdmin?: boolean } = {},
): Promise<UserCreditBreakdown> {
  const state = await getUserBillingState(userId, { isAdmin: opts.isAdmin });
  if (!state) return EMPTY_BREAKDOWN;

  const lots = await db.transaction(async (tx) => {
    await prepareLots(tx, userId);
    return summarizeLots(tx, userId);
  });

  return buildCreditBreakdown(lots);
}

function buildCreditBreakdown(
  lots: Awaited<ReturnType<typeof summarizeLots>>,
): UserCreditBreakdown {
  const byKind = new Map(lots.map((l) => [l.kind, l]));
  const pick = (kind: "plan" | "free" | "gifted" | "purchased") => {
    const lot = byKind.get(kind);
    return {
      cents: lot?.remainingCents ?? 0,
      expiresAt: lot ? lot.expiresAt.toISOString() : null,
    };
  };
  const plan = pick("plan");
  const free = pick("free");
  const gifted = pick("gifted");
  const purchased = pick("purchased");

  return {
    totalBalanceCents: plan.cents + free.cents + gifted.cents + purchased.cents,
    planCreditCents: plan.cents,
    freeCreditCents: free.cents,
    giftedCreditCents: gifted.cents,
    purchasedCreditCents: purchased.cents,
    planExpiresAt: plan.expiresAt,
    freeExpiresAt: free.expiresAt,
    giftedExpiresAt: gifted.expiresAt,
    purchasedExpiresAt: purchased.expiresAt,
  };
}

/** Billing display receipt: entitlement, role, wallet and lot detail from the
 * same owner lock used by collection and spending. Metering projections
 * loaded later are independently sampled, not a settlement receipt. */
export async function getUserBillingReceipt(userId: string) {
  const { normalizePlanId, shouldAutoRevertToFree } = await import("./plans");
  const selection = {
    plan: users.plan,
    creditBalanceCents: users.creditBalanceCents,
    billingCycleAnchor: users.billingCycleAnchor,
    isAdmin: users.isAdmin,
    billingAnchorAt: users.billingAnchorAt,
    currentPeriodStart: users.currentPeriodStart,
    currentPeriodEnd: users.currentPeriodEnd,
    subscriptionStatus: users.subscriptionStatus,
    cancelAtPeriodEnd: users.cancelAtPeriodEnd,
    autoStepDownOnOverflow: users.autoStepDownOnOverflow,
  };
  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select(selection)
      .from(users)
      .where(eq(users.id, userId))
      .for("update");
    if (!locked) return null;
    // Evaluate time after acquiring the lock, including delayed collections.
    const now = new Date();
    const prepared = await prepareLots(tx, userId, now);
    if (
      !locked.isAdmin &&
      shouldAutoRevertToFree(
        locked.plan,
        locked.billingCycleAnchor,
        now.getTime(),
      )
    ) {
      await expirePlanLots(
        tx,
        userId,
        prepared.balanceCents,
        "Subscription ended - unused plan credit expired",
      );
      await tx
        .update(users)
        .set({
          plan: "free",
          planGrantBalanceCents: 0,
          billingSubscriptionCode: null,
          billingCycleAnchor: null,
          billingAnchorAt: new Date(),
          currentPeriodStart: null,
          currentPeriodEnd: null,
          subscriptionStatus: null,
          cancelAtPeriodEnd: false,
        })
        .where(eq(users.id, userId));
    }
    const [[current], lots] = await Promise.all([
      tx.select(selection).from(users).where(eq(users.id, userId)),
      summarizeLots(tx, userId, now),
    ]);
    if (!current) return null;
    return {
      ...current,
      plan: normalizePlanId(current.plan) ?? "free",
      breakdown: buildCreditBreakdown(lots),
    };
  });
}
