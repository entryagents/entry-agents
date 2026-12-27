import { nanoid } from "nanoid";
import { getServerSession } from "@/lib/session/get-server-session";
import { createCheckoutSession } from "@/lib/billing/bachs";
import {
  PLAN_CATALOG,
  ACTIVE_PLAN_IDS,
  normalizePlanId,
  localCurrencyOptionsFor,
  localCurrencyOptionsForPlan,
} from "@/lib/billing/plans";

type SupportedBillingCurrency = "NGN" | "GHS" | "KES" | "USD";

// Both wallet balances and ledger amounts use PostgreSQL signed INTEGER cents.
const MAX_LEDGER_AMOUNT_CENTS = 2_147_483_647;

interface CheckoutRequest {
  /** Plan id (e.g. "sprint_weekly", "sprint_monthly", "builder_weekly", "builder_monthly", "scale_weekly", "scale_monthly"). */
  planId?: string;
  /** For a one-off wallet top-up instead of a plan pass. $1 = $1, so this is the exact credit granted. */
  topupAmountCents?: number;
  /**
   * Optional explicit billing currency ("NGN" | "GHS" | "KES" | "USD").
   * When omitted, requests originating from Nigeria (`x-vercel-ip-country: NG`)
   * automatically default to "NGN"; all others default to USD / adaptive pricing.
   */
  currency?: SupportedBillingCurrency;
  /** Legacy window refill method option for the Entry plan. */
  windowMode?: "rolling" | "fixed";
}

function resolveCheckoutBillingCurrency(
  requested: string | undefined,
  countryHeader: string | null,
): SupportedBillingCurrency | undefined {
  if (requested === "USD") return "USD";
  if (requested === "NGN" || requested === "GHS" || requested === "KES") {
    return requested;
  }
  if (countryHeader?.trim().toUpperCase() === "NG") {
    return "NGN";
  }
  return undefined;
}

/**
 * Starts a one-time Bachs hosted checkout for either a plan pass (7-day or
 * monthly) or a never-expiring wallet top-up.
 *
 * All Entry checkouts are one-time payments so customers in Nigeria (and
 * other supported local markets) can pay seamlessly with Naira bank transfer,
 * local cards, or USSD, while international customers pay in USD.
 */
export async function POST(req: Request) {
  const session = await getServerSession();
  if (!session?.user?.id || !session.user.email) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }

  const body = (await req.json().catch(() => null)) as CheckoutRequest;
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    (body.currency !== undefined &&
      !["NGN", "USD", "GHS", "KES"].includes(body.currency))
  ) {
    return Response.json(
      { error: "Unsupported checkout currency or request" },
      { status: 400 },
    );
  }
  // Presence, not truthiness, determines which operation was requested.
  // Malformed or conflicting input must not accidentally start a payment.
  const hasTopup = Object.hasOwn(body, "topupAmountCents");
  const hasPlan = Object.hasOwn(body, "planId");
  if (hasTopup === hasPlan) {
    return Response.json(
      {
        error:
          "Select exactly one checkout operation: planId or topupAmountCents",
      },
      { status: 400 },
    );
  }
  const origin = new URL(req.url).origin;
  const successUrl = `${origin}/billing/callback`;
  const cancelUrl = `${origin}/pricing`;
  const country = req.headers.get("x-vercel-ip-country");
  const billingCurrency = resolveCheckoutBillingCurrency(
    body.currency,
    country,
  );

  try {
    if (hasTopup) {
      const amount = body.topupAmountCents;
      if (
        typeof amount !== "number" ||
        !Number.isSafeInteger(amount) ||
        amount < 100 ||
        amount > MAX_LEDGER_AMOUNT_CENTS
      ) {
        return Response.json(
          {
            error:
              "topupAmountCents must be integer cents between 100 and the ledger limit",
          },
          { status: 400 },
        );
      }

      const reference = `topup_${session.user.id}_${nanoid()}`;
      const result = await createCheckoutSession({
        reference,
        email: session.user.email,
        amountCents: amount,
        successUrl,
        cancelUrl,
        currencyOptions: localCurrencyOptionsFor(amount),
        billingCurrency,
        metadata: {
          userId: session.user.id,
          kind: "topup",
          usdAmountCents: String(amount),
          billingCurrency: billingCurrency ?? "USD",
        },
      });

      return Response.json({
        checkoutId: result.checkoutId,
        checkoutUrl: result.checkoutUrl,
        reference,
        usdAmountCents: amount,
        currency: billingCurrency ?? "USD",
        oneTime: true,
      });
    }

    const normalizedPlanId =
      typeof body.planId === "string" ? normalizePlanId(body.planId) : null;
    if (
      !normalizedPlanId ||
      normalizedPlanId === "free" ||
      !ACTIVE_PLAN_IDS.includes(normalizedPlanId)
    ) {
      return Response.json(
        {
          error:
            "planId must be a valid paid plan (sprint_weekly, sprint_monthly, builder_weekly, builder_monthly, scale_weekly, scale_monthly)",
        },
        { status: 400 },
      );
    }

    const plan = PLAN_CATALOG[normalizedPlanId];
    const reference = `pass_${plan.id}_${session.user.id}_${nanoid()}`;
    const passMetadata: Record<string, string> = {
      userId: session.user.id,
      kind: "plan_pass",
      planId: plan.id,
      usdAmountCents: String(plan.priceUsdCents),
      billingCurrency: billingCurrency ?? "USD",
    };

    const result = await createCheckoutSession({
      reference,
      email: session.user.email,
      amountCents: plan.priceUsdCents,
      currencyOptions: localCurrencyOptionsForPlan(plan),
      billingCurrency,
      successUrl,
      cancelUrl,
      metadata: passMetadata,
    });

    return Response.json({
      checkoutId: result.checkoutId,
      checkoutUrl: result.checkoutUrl,
      reference,
      usdAmountCents: plan.priceUsdCents,
      currency: billingCurrency ?? "USD",
      oneTime: true,
    });
  } catch (error) {
    console.error("[billing] checkout creation failed:", error);
    return Response.json(
      { error: "Checkout is temporarily unavailable" },
      { status: 500 },
    );
  }
}
