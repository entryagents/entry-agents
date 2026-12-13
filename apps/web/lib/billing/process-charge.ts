import "server-only";

import { eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import {
  billingWebhookEvents,
  creditTransactions,
  platformSettings,
  users,
} from "@/lib/db/schema";
import {
  getPlanDefinition,
  normalizeEntryWindowMode,
  normalizePlanId,
  resolvePlanForProductId,
  type EntryWindowMode,
} from "@/lib/billing/plans";
import {
  buildSubscriptionCycleIdempotencyKey,
  isSubscriptionStatusEligibleForGrant,
  resolveBillingPeriod,
} from "@/lib/billing/cycle-boundaries";
import { findUserIdByBillingCustomerCode } from "@/lib/billing/credit-ledger";
import { addLot, expirePlanLots, prepareLots } from "@/lib/billing/credit-lots";

export interface ChargeOutcome {
  reference: string;
  customerId: string | null;
  subscriptionId?: string | null;
  metadataUserId: string | null;
  metadataKind: string | null;
  metadataPlanId: string | null;
  metadataUsdAmountCents: number | null;
  metadataWindowMode?: EntryWindowMode | string | null;
  productId: string | null;
  fallbackAmountCents: number | null;
  /** Authoritative Bachs UTC cycle start (current_period_start / previously_billed_at). */
  currentPeriodStart?: Date | string | null;
  /** Authoritative Bachs UTC cycle end (current_period_end / next_billed_at). */
  currentPeriodEnd?: Date | string | null;
  /** Bachs subscription status (never mint next cycle lot while past_due/unpaid). */
  subscriptionStatus?: string | null;
  cancelAtPeriodEnd?: boolean;
  /** Currency actually billed to the customer (e.g. "NGN", "USD", "GHS", "KES"). */
  paidCurrency?: string | null;
  /** Raw decimal amount in paidCurrency reported by Bachs. */
  paidAmount?: string | null;
  /** Payment channel reported by Bachs (e.g. "bank_transfer", "card", "ussd"). */
  paymentMethod?: string | null;
}

function formatPaymentSuffix(outcome: ChargeOutcome): string {
  const parts: string[] = [];
  if (outcome.paidCurrency) parts.push(outcome.paidCurrency.toUpperCase());
  if (outcome.paymentMethod) {
    parts.push(outcome.paymentMethod.replaceAll("_", " "));
  }
  return parts.length > 0 ? ` (${parts.join(" · ")})` : "";
}

/** Credits a successful charge atomically with its idempotency marker. */
export async function processChargeSuccess(
  outcome: ChargeOutcome,
): Promise<{ credited: boolean; alreadyProcessed: boolean }> {
  const eventKey = `collection.succeeded:${outcome.reference}`;
  const userId =
    outcome.metadataUserId ??
    (outcome.customerId
      ? await findUserIdByBillingCustomerCode(outcome.customerId)
      : null);

  if (!userId) {
    console.warn("[billing] collection.succeeded: no matching user", {
      customerId: outcome.customerId,
      reference: outcome.reference,
    });
    return { credited: false, alreadyProcessed: false };
  }

  const isTopup = outcome.metadataKind === "topup";
  const isPlanPass = outcome.metadataKind === "plan_pass";
  const topupCents =
    outcome.metadataUsdAmountCents ?? outcome.fallbackAmountCents;
  // Prefer resolving from the live productId first so an in-place subscription
  // upgrade (PATCH /v1/subscriptions/{id}) never reverts to a stale
  // metadata.planId copied from the original subscription creation.
  const planFromProduct = resolvePlanForProductId(outcome.productId);
  const planId = planFromProduct ?? normalizePlanId(outcome.metadataPlanId);

  if (isTopup && (topupCents == null || topupCents <= 0)) {
    throw new Error(`Unpriced top-up charge ${outcome.reference}`);
  }
  if (!isTopup && !planId) {
    throw new Error(`Unresolved subscription plan for ${outcome.reference}`);
  }
  if (
    !isTopup &&
    !isPlanPass &&
    !isSubscriptionStatusEligibleForGrant(outcome.subscriptionStatus)
  ) {
    return { credited: false, alreadyProcessed: false };
  }

  const paymentSuffix = formatPaymentSuffix(outcome);

  const result = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: billingWebhookEvents.id })
      .from(billingWebhookEvents)
      .where(eq(billingWebhookEvents.eventKey, eventKey))
      .limit(1);
    if (existing) {
      return { credited: false, alreadyProcessed: true };
    }

    if (isTopup) {
      const prepared = await prepareLots(tx, userId);
      await addLot(tx, userId, {
        kind: "purchased",
        cents: topupCents!,
        balanceBeforeCents: prepared.balanceCents,
        plan: prepared.plan,
        billingCycleAnchor: prepared.billingCycleAnchor,
        billingReference: outcome.reference,
      });
      const [updated] = await tx
        .update(users)
        .set({
          billingCustomerCode: outcome.customerId ?? undefined,
          creditBalanceCents: sql`${users.creditBalanceCents} + ${topupCents}`,
        })
        .where(eq(users.id, userId))
        .returning({ creditBalanceCents: users.creditBalanceCents });
      if (!updated) throw new Error(`User ${userId} not found for top-up`);

      await tx.insert(creditTransactions).values({
        id: nanoid(),
        userId,
        type: "topup",
        amountCents: topupCents!,
        balanceAfterCents: updated.creditBalanceCents,
        description: `Wallet top-up${paymentSuffix}`,
        billingReference: outcome.reference,
      });
    } else {
      const plan = getPlanDefinition(planId!);
      const now = new Date();
      const [existingUserRow] = await tx
        .select({ billingAnchorAt: users.billingAnchorAt })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      const resolvedPeriod = resolveBillingPeriod({
        cadence: plan.cadence,
        billingAnchorAt: isPlanPass
          ? now
          : (existingUserRow?.billingAnchorAt ?? now),
        bachs:
          !isPlanPass &&
          (outcome.currentPeriodStart || outcome.currentPeriodEnd)
            ? {
                currentPeriodStart: outcome.currentPeriodStart,
                currentPeriodEnd: outcome.currentPeriodEnd,
              }
            : null,
        now,
      });

      // Deduplicate subscription cycle grants per (subscriptionId, periodStart)
      // so repeated subscription.updated / invoice.paid deliveries never double-mint.
      const cycleKey =
        !isPlanPass && outcome.subscriptionId
          ? buildSubscriptionCycleIdempotencyKey({
              subscriptionId: outcome.subscriptionId,
              periodStart: resolvedPeriod.periodStart,
            })
          : null;
      if (cycleKey) {
        const [existingCycle] = await tx
          .select({ id: billingWebhookEvents.id })
          .from(billingWebhookEvents)
          .where(eq(billingWebhookEvents.eventKey, cycleKey))
          .limit(1);
        if (existingCycle) {
          return { credited: false, alreadyProcessed: true };
        }
      }

      const newAnchor = resolvedPeriod.periodStart;
      const immutableAnchor = isPlanPass
        ? resolvedPeriod.periodStart
        : (existingUserRow?.billingAnchorAt ?? resolvedPeriod.periodStart);
      const prepared = await prepareLots(tx, userId);
      const ended = await expirePlanLots(
        tx,
        userId,
        prepared.balanceCents,
        isPlanPass
          ? "Previous plan credit replaced by new pass"
          : "Previous plan credit expired at renewal",
      );
      await addLot(tx, userId, {
        kind: "plan",
        cents: plan.creditGrantCents,
        balanceBeforeCents: ended.balanceCents,
        plan: planId!,
        billingCycleAnchor: newAnchor,
        expiresAt: resolvedPeriod.periodEnd,
        billingReference: outcome.reference,
      });
      const [updated] = await tx
        .update(users)
        .set({
          billingCustomerCode: outcome.customerId ?? undefined,
          billingSubscriptionCode: isPlanPass
            ? null
            : (outcome.subscriptionId ?? undefined),
          plan: planId!,
          billingCycleAnchor: newAnchor,
          billingAnchorAt: immutableAnchor,
          currentPeriodStart: resolvedPeriod.periodStart,
          currentPeriodEnd: resolvedPeriod.periodEnd,
          subscriptionStatus: outcome.subscriptionStatus ?? "active",
          cancelAtPeriodEnd: isPlanPass
            ? true
            : Boolean(outcome.cancelAtPeriodEnd),
          creditBalanceCents: sql`${users.creditBalanceCents} + ${plan.creditGrantCents}`,
        })
        .where(eq(users.id, userId))
        .returning({ creditBalanceCents: users.creditBalanceCents });
      if (!updated)
        throw new Error(`User ${userId} not found for subscription`);

      if (cycleKey) {
        await tx.insert(billingWebhookEvents).values({
          id: nanoid(),
          eventKey: cycleKey,
          eventType: "subscription.cycle_grant",
          payload: {
            subscriptionId: outcome.subscriptionId,
            periodStart: resolvedPeriod.periodStart.toISOString(),
            periodEnd: resolvedPeriod.periodEnd.toISOString(),
          },
        });
      }

      if (plan.id === "entry") {
        // Lock the Entry window mode to this new 1-month billingCycleAnchor.
        // If metadata carried an explicit windowMode, apply it; otherwise
        // preserve the user's existing mode (checking legacy key too) and lock it.
        const [entryModeRow] = await tx
          .select({ titleModelId: platformSettings.titleModelId })
          .from(platformSettings)
          .where(eq(platformSettings.id, `entry_window_mode:${userId}`))
          .limit(1);
        const existingModeRow =
          entryModeRow ??
          (
            await tx
              .select({ titleModelId: platformSettings.titleModelId })
              .from(platformSettings)
              .where(eq(platformSettings.id, `goat_window_mode:${userId}`))
              .limit(1)
          )[0];
        const modeToLock = outcome.metadataWindowMode
          ? normalizeEntryWindowMode(outcome.metadataWindowMode)
          : normalizeEntryWindowMode(existingModeRow?.titleModelId);
        const anchorIso = newAnchor.toISOString();

        await tx
          .insert(platformSettings)
          .values({
            id: `entry_window_mode:${userId}`,
            titleModelId: modeToLock,
            disabledReason: anchorIso,
            updatedAt: newAnchor,
          })
          .onConflictDoUpdate({
            target: platformSettings.id,
            set: {
              titleModelId: modeToLock,
              disabledReason: anchorIso,
              updatedAt: newAnchor,
            },
          });
      }

      const cadenceLabel = plan.cadence === "weekly" ? "7-day" : "30-day";
      await tx.insert(creditTransactions).values({
        id: nanoid(),
        userId,
        type: "subscription_grant",
        amountCents: plan.creditGrantCents,
        balanceAfterCents: updated.creditBalanceCents,
        description: isPlanPass
          ? `${plan.name} ${cadenceLabel} pass${paymentSuffix}`
          : `${plan.name} plan renewal${paymentSuffix}`,
        billingReference: outcome.reference,
      });
    }

    await tx.insert(billingWebhookEvents).values({
      id: nanoid(),
      eventKey,
      eventType: "collection.succeeded",
      payload: outcome as unknown as Record<string, unknown>,
    });

    return { credited: true, alreadyProcessed: false };
  });

  if (result.credited && !isTopup && planId && planId !== "free") {
    const { reconcileUserSandboxesOnPlanUpgrade } =
      await import("@/lib/sandbox/upgrade-reconcile");
    await reconcileUserSandboxesOnPlanUpgrade(userId).catch((err) => {
      console.warn(
        "[billing] Best-effort reconcileUserSandboxesOnPlanUpgrade failed:",
        err,
      );
    });
  }

  if (result.credited) {
    if (isTopup && topupCents) {
      void import("@/lib/email/client")
        .then(({ sendCreditTopupReceiptEmail }) =>
          sendCreditTopupReceiptEmail({
            userId,
            reference: outcome.reference,
            amountCents: topupCents,
          }),
        )
        .catch(() => {});
    } else if (planId && planId !== "free") {
      const plan = getPlanDefinition(planId);
      void import("@/lib/email/client")
        .then(({ sendSubscriptionConfirmedEmail }) =>
          sendSubscriptionConfirmedEmail({
            userId,
            reference: outcome.reference,
            planName: plan.name,
            creditGrantCents: plan.creditGrantCents,
          }),
        )
        .catch(() => {});
    }
  }

  return result;
}
