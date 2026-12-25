import { beforeEach, expect, mock, test } from "bun:test";
import { ACTIVE_PLAN_IDS, PLAN_CATALOG } from "@/lib/billing/plans";

let signedIn = true;
const checkout = mock(async (_request: unknown) => ({
  checkoutId: "checkout-1",
  checkoutUrl: "https://example.test/checkout",
}));
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () =>
    signedIn ? { user: { id: "user-test", email: "test@example.test" } } : null,
}));
mock.module("@/lib/billing/bachs", () => ({ createCheckoutSession: checkout }));
const { POST } = await import("./route");

function makeRequest(body: unknown) {
  return new Request("https://example.test/api/billing/checkout", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-vercel-ip-country": "NG",
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  checkout.mockClear();
  signedIn = true;
});

test("all active pass IDs preserve explicit USD and NGN even in Nigeria", async () => {
  for (const planId of ACTIVE_PLAN_IDS.filter((id) => id !== "free")) {
    for (const currency of ["USD", "NGN"]) {
      const result = await POST(makeRequest({ planId, currency }));
      expect(result.status).toBe(200);
      const payload = await result.json();
      expect(payload.currency).toBe(currency);
      expect(payload.usdAmountCents).toBe(PLAN_CATALOG[planId].priceUsdCents);
      expect(checkout.mock.calls.at(-1)?.[0]).toMatchObject({
        billingCurrency: currency,
        amountCents: PLAN_CATALOG[planId].priceUsdCents,
        metadata: { planId, billingCurrency: currency, kind: "plan_pass" },
      });
    }
  }
});

test("rejects unauthenticated, retired, malformed, or invalid currency without creating checkout", async () => {
  signedIn = false;
  expect(
    (await POST(makeRequest({ planId: "builder_weekly", currency: "USD" })))
      .status,
  ).toBe(401);
  signedIn = true;
  for (const planId of ["free", "plus", "entry", "goat", "toString", "bad"]) {
    expect((await POST(makeRequest({ planId, currency: "USD" }))).status).toBe(
      400,
    );
  }
  expect(
    (await POST(makeRequest({ planId: "builder_weekly", currency: "BTC" })))
      .status,
  ).toBe(400);
  expect((await POST(makeRequest(null))).status).toBe(400);
  expect(checkout).not.toHaveBeenCalled();
});

test("wallet top-up preserves chosen currency", async () => {
  const result = await POST(
    makeRequest({ topupAmountCents: 500, currency: "USD" }),
  );
  expect(result.status).toBe(200);
  expect(checkout.mock.calls.at(-1)?.[0]).toMatchObject({
    amountCents: 500,
    billingCurrency: "USD",
    metadata: { kind: "topup" },
  });
});
