import { nanoid } from "nanoid";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { billingWebhookEvents, users } from "@/lib/db/schema";
import { verifyBachsSignature } from "@/lib/billing/bachs";
import { pickChargeReference } from "@/lib/billing/charge-dedup";
import { processChargeSuccess } from "@/lib/billing/process-charge";
import { resolvePlanForProductId } from "@/lib/billing/plans";
import { downgradeToFreeOnSubscriptionEnd } from "@/lib/billing/credit-ledger";
import { currentSubscriptionStatusPatch } from "@/lib/billing/subscription-status-sync";
import { isUniqueConstraintViolation } from "./is-unique-constraint";

interface BachsCollectionSucceededData {
  id?: string | null;
  invoice_id?: string | null;
  checkout_id: string | null;
  subscription_id?: string | null;
  reference: string | null;
  status: string;
  amount: string;
  currency: string;
  payment_method?: string | null;
  payment_method_type?: string | null;
  channel?: string | null;
  product_id?: string | null;
  product?: { id?: string | null } | null;
  lines?: Array<{ product_id?: string | null }> | null;
  customer: {
    id?: string | null;
    customer_id?: string | null;
    email?: string | null;
  } | null;
  metadata: Record<string, unknown> | null;
}

interface BachsSubscriptionEventData {
  subscription_id?: string;
  id?: string;
  customer: { customer_id?: string | null; id?: string | null } | null;
  status?: string;
}

async function claimEventOnce(
  eventKey: string,
  eventType: string,
  payload: unknown,
): Promise<boolean> {
  try {
    await db.insert(billingWebhookEvents).values({
      id: nanoid(),
      eventKey,
      eventType,
      payload,
    });
    return true;
  } catch (error) {
    if (isUniqueConstraintViolation(error)) {
      return false;
    }
    throw error;
  }
}

/** Status-only notifications never bind a customer to a subscription or
 * advance a pass. The same owner lock as collection protects replacement
 * passes and the event receipt is written in the same transaction. */
async function syncCurrentSubscriptionStatus(input: {
  eventKey: string;
  eventType: string;
  payload: unknown;
  customerId: string;
  subscriptionId: string;
  periodStart?: string | null;
  periodEnd?: string | null;
  status?: string | null;
  cancelAtPeriodEnd?: boolean | null;
}) {
  await db.transaction(async (tx) => {
    const owners = input.customerId
      ? await tx
          .select({
            id: users.id,
            plan: users.plan,
            billingSubscriptionCode: users.billingSubscriptionCode,
            billingCycleAnchor: users.billingCycleAnchor,
            currentPeriodEnd: users.currentPeriodEnd,
          })
          .from(users)
          .where(eq(users.billingCustomerCode, input.customerId))
          .orderBy(users.id)
          .limit(2)
          .for("update")
      : [];
    const receipt = await tx
      .insert(billingWebhookEvents)
      .values({
        id: nanoid(),
        eventKey: input.eventKey,
        eventType: input.eventType,
        payload: input.payload,
      })
      .onConflictDoNothing({ target: billingWebhookEvents.eventKey })
      .returning({ id: billingWebhookEvents.id });
    if (receipt.length !== 1 || owners.length !== 1) return;
    const current = owners[0]!;
    const patch = currentSubscriptionStatusPatch({ ...input, current });
    if (!patch) return;
    await tx.update(users).set(patch).where(eq(users.id, current.id));
  });
}

/** Decimal string -> USD integer cents. Null for anything not USD. */
function usdDecimalToCents(
  amount: string | null,
  currency: string | null,
): number | null {
  if (currency !== "USD" || !amount) return null;
  const parsed = Number(amount);
  if (!Number.isFinite(parsed)) return null;
  return Math.round(parsed * 100);
}

/**
 * Bachs webhook endpoint.
 *
 * Verifies X-Bachs-Signature-V2 over `{timestamp}.{rawBody}` (HMAC-SHA256)
 * with replay tolerance, then switches on `event.type`. Webhooks are the
 * source of truth for fulfilment; the callback page only paints a faster
 * result and races on the same idempotency claim.
 */
export async function POST(req: Request) {
  const rawBody = await req.text();

  const signatureV2 = req.headers.get("x-bachs-signature-v2");
  const signatureV1 = req.headers.get("x-bachs-signature");
  const timestamp = req.headers.get("x-bachs-timestamp");

  const verified = verifyBachsSignature({
    rawBody,
    timestampHeader: timestamp,
    signatureV2Header: signatureV2,
    signatureHeader: signatureV1,
  });

  if (!verified) {
    console.error("[billing/webhook] Invalid Bachs signature");
    return Response.json({ error: "Invalid signature" }, { status: 401 });
  }

  let event: { id?: string; type?: string; data?: Record<string, unknown> };
  try {
    event = JSON.parse(rawBody);
  } catch {
    return Response.json({ error: "Malformed JSON" }, { status: 400 });
  }

  const type = event.type;
  if (!type || !event.data) {
    return Response.json({ received: true });
  }

  try {
    switch (type) {
      case "collection.succeeded":
      case "invoice.paid": {
        const data = event.data as unknown as BachsCollectionSucceededData;
        const metadata = data.metadata ?? {};

        const metadataUserId =
          typeof metadata.userId === "string" ? metadata.userId : null;
        const metadataKind =
          typeof metadata.kind === "string" ? metadata.kind : null;
        const metadataPlanId =
          typeof metadata.planId === "string" ? metadata.planId : null;
        const metadataWindowMode =
          typeof metadata.windowMode === "string" ? metadata.windowMode : null;
        const metadataUsdAmountCents =
          typeof metadata.usdAmountCents === "number"
            ? metadata.usdAmountCents
            : typeof metadata.usdAmountCents === "string" &&
                Number.isFinite(Number(metadata.usdAmountCents))
              ? Number(metadata.usdAmountCents)
              : null;

        const productId =
          data.product_id ??
          data.product?.id ??
          data.lines?.[0]?.product_id ??
          null;

        const customerId =
          data.customer?.id ?? data.customer?.customer_id ?? null;

        const reference = pickChargeReference({
          reference: data.reference,
          checkoutId: data.checkout_id,
          invoiceId: data.invoice_id,
          chargeId: data.id,
          eventId: event.id,
          metadataKind,
        });
        if (!reference) {
          // Do not credit under an unrelated delivery id. An authoritative
          // provider retry or reconciliation can complete this payment.
          return Response.json(
            { error: "Payment identity unavailable" },
            { status: 503 },
          );
        }

        const subscriptionObj = data as {
          subscription?: {
            id?: string | null;
            current_period_start?: string | null;
            current_period_end?: string | null;
            previously_billed_at?: string | null;
            next_billed_at?: string | null;
            status?: string | null;
            cancel_at_period_end?: boolean | null;
          } | null;
          current_period_start?: string | null;
          current_period_end?: string | null;
          period_start?: string | null;
          period_end?: string | null;
        };

        const subscriptionId =
          data.subscription_id ?? subscriptionObj.subscription?.id ?? null;

        const currentPeriodStart =
          subscriptionObj.current_period_start ??
          subscriptionObj.period_start ??
          subscriptionObj.subscription?.current_period_start ??
          subscriptionObj.subscription?.previously_billed_at ??
          null;
        const currentPeriodEnd =
          subscriptionObj.current_period_end ??
          subscriptionObj.period_end ??
          subscriptionObj.subscription?.current_period_end ??
          subscriptionObj.subscription?.next_billed_at ??
          null;

        const paymentMethodRaw =
          data.payment_method_type ??
          data.payment_method ??
          data.channel ??
          null;
        const paymentMethod =
          typeof paymentMethodRaw === "string" && paymentMethodRaw.trim()
            ? paymentMethodRaw.trim()
            : null;
        const paidCurrency =
          (typeof data.currency === "string" && data.currency.trim()) ||
          (typeof metadata.billingCurrency === "string"
            ? metadata.billingCurrency
            : null);

        await processChargeSuccess({
          reference,
          checkoutId: data.checkout_id,
          customerId,
          subscriptionId,
          metadataUserId,
          metadataKind,
          metadataPlanId,
          metadataUsdAmountCents,
          metadataWindowMode,
          productId,
          fallbackAmountCents: usdDecimalToCents(data.amount, data.currency),
          currentPeriodStart,
          currentPeriodEnd,
          subscriptionStatus: subscriptionObj.subscription?.status ?? "active",
          cancelAtPeriodEnd: Boolean(
            subscriptionObj.subscription?.cancel_at_period_end,
          ),
          paidCurrency,
          paidAmount: typeof data.amount === "string" ? data.amount : null,
          paymentMethod,
        });
        break;
      }

      case "customer.subscription.created": {
        const data = event.data as unknown as BachsSubscriptionEventData & {
          current_period_start?: string | null;
          current_period_end?: string | null;
          previously_billed_at?: string | null;
          next_billed_at?: string | null;
          cancel_at_period_end?: boolean | null;
        };
        const subscriptionId = data.subscription_id ?? data.id;
        if (!subscriptionId) break;

        const eventKey = `customer.subscription.created:${subscriptionId}`;
        await syncCurrentSubscriptionStatus({
          eventKey,
          eventType: type,
          payload: event.data,
          customerId: data.customer?.id ?? data.customer?.customer_id ?? "",
          subscriptionId,
          periodStart: data.current_period_start ?? data.previously_billed_at,
          periodEnd: data.current_period_end ?? data.next_billed_at,
          status: data.status,
          cancelAtPeriodEnd: data.cancel_at_period_end,
        });
        break;
      }

      case "customer.subscription.deleted": {
        const data = event.data as unknown as BachsSubscriptionEventData;
        const subscriptionId = data.subscription_id ?? data.id;
        if (!subscriptionId) break;

        const eventKey = `customer.subscription.deleted:${subscriptionId}`;
        const isNew = await claimEventOnce(eventKey, type, event.data);
        if (!isNew) break;

        const customerId =
          data.customer?.id ?? data.customer?.customer_id ?? "";
        const result = await downgradeToFreeOnSubscriptionEnd(
          customerId,
          subscriptionId,
          { markCanceled: true },
        );
        if (result.downgraded && result.userId) {
          void import("@/lib/email/client")
            .then(({ sendSubscriptionCancelledEmail }) =>
              sendSubscriptionCancelledEmail({
                userId: result.userId!,
                subscriptionId,
              }),
            )
            .catch(() => {});
        } else if (!result.downgraded && result.userId) {
          console.log(
            "[billing/webhook] subscription.deleted for user:",
            result.userId,
            "-- code mismatch or already free, no downgrade",
          );
        }
        break;
      }

      case "customer.subscription.updated": {
        const data = event.data as unknown as {
          subscription_id?: string;
          id?: string;
          product_id?: string | null;
          product?: { id?: string } | null;
          customer?: { customer_id?: string | null; id?: string | null } | null;
          status?: string;
          cancel_at_period_end?: boolean | null;
          current_period_start?: string | null;
          current_period_end?: string | null;
          previously_billed_at?: string | null;
          next_billed_at?: string | null;
        };

        const subscriptionId = data.subscription_id ?? data.id;
        if (!subscriptionId) break;

        const eventKey = event.id
          ? `${type}:${event.id}`
          : `${type}:${subscriptionId}:${data.status ?? "unknown"}:${data.current_period_end ?? ""}`;

        const planId = resolvePlanForProductId(
          data.product_id ?? data.product?.id ?? null,
        );
        const customerId =
          data.customer?.id ?? data.customer?.customer_id ?? "";

        // Terminal statuses downgrade immediately. Note: `cancel_at_period_end: true`
        // with `status === "active"` MUST keep paid plan and credits active until
        // `customer.subscription.deleted` (or `now > periodEnd`).
        const normalizedStatus = (data.status ?? "").toLowerCase();
        const isTerminal =
          normalizedStatus === "canceled" ||
          normalizedStatus === "cancelled" ||
          normalizedStatus === "paused";
        const isPastDueOrUnpaid =
          normalizedStatus === "past_due" || normalizedStatus === "unpaid";

        if (!isTerminal && !isPastDueOrUnpaid && (!planId || !customerId)) {
          await claimEventOnce(eventKey, type, event.data);
          break;
        }

        if (isTerminal) {
          const isNew = await claimEventOnce(eventKey, type, event.data);
          if (isNew) {
            await downgradeToFreeOnSubscriptionEnd(customerId, subscriptionId);
          }
          break;
        }

        await syncCurrentSubscriptionStatus({
          eventKey,
          eventType: type,
          payload: event.data,
          customerId,
          subscriptionId,
          periodStart: data.current_period_start ?? data.previously_billed_at,
          periodEnd: data.current_period_end ?? data.next_billed_at,
          status: data.status,
          cancelAtPeriodEnd: data.cancel_at_period_end,
        });
        break;
      }

      default:
        break;
    }
  } catch (error) {
    console.error("[billing/webhook] Failed to process event:", error);
    return Response.json(
      { error: "Internal processing error, please retry" },
      { status: 500 },
    );
  }

  return Response.json({ received: true });
}
