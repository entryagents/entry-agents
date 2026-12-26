import { beforeEach, expect, mock, test } from "bun:test";
import {
  ACTIVE_PLAN_IDS,
  PLAN_CATALOG,
  normalizePlanId,
} from "@/lib/billing/plans";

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

test("requires exactly one valid purchase operation before contacting payment provider", async () => {
  const invalid = [
    {},
    [],
    null,
    1,
    { planId: "builder_weekly", topupAmountCents: 100 },
    { planId: "builder_weekly", topupAmountCents: 0 },
    { planId: "builder_weekly", topupAmountCents: null },
    { planId: null, topupAmountCents: 100 },
    { topupAmountCents: 0 },
    { topupAmountCents: null },
    { topupAmountCents: false },
    { topupAmountCents: 99 },
    { topupAmountCents: 100.5 },
    { topupAmountCents: "100" },
    { topupAmountCents: 2_147_483_648 },
    { topupAmountCents: Number.MAX_SAFE_INTEGER + 1 },
    { planId: { toString: "builder_weekly" } },
    { planId: ["builder_weekly"] },
  ];
  for (const body of invalid) {
    const result = await POST(makeRequest(body));
    expect(result.status).toBe(400);
  }
  const malformed = new Request("https://example.test/api/billing/checkout", {
    method: "POST",
    body: "{",
  });
  expect((await POST(malformed)).status).toBe(400);
  expect(checkout).not.toHaveBeenCalled();
});

test("plan normalization accepts only own catalog entries and keeps legacy mappings", () => {
  for (const planId of [
    "toString",
    "constructor",
    "__proto__",
    "hasOwnProperty",
  ]) {
    expect(normalizePlanId(planId)).toBeNull();
  }
  expect(normalizePlanId("goat")).toBe("entry");
  expect(normalizePlanId("builder_weekly")).toBe("builder_weekly");
});

test("provider failure returns a generic message rather than raw provider details", async () => {
  checkout.mockRejectedValueOnce(new Error("provider-internal-fixture-marker"));
  const response = await POST(
    makeRequest({ topupAmountCents: 100, currency: "USD" }),
  );
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({
    error: "Checkout is temporarily unavailable",
  });
  expect(checkout).toHaveBeenCalledTimes(1);
});
