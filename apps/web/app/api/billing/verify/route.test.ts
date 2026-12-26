import { beforeEach, expect, mock, test } from "bun:test";

let providerStatus = "completed";
let paymentStatus: string | null = "paid";
let chargeStatus: string | null = "succeeded";
let owner = "user-test";
let reference: string | null = "pass-reference";
let outcome = { credited: true, alreadyProcessed: false };
const checkout = mock(async (_id: string) => ({
  status: providerStatus,
  paymentStatus,
  chargeStatus,
  reference,
  checkoutId: "checkout-1",
  metadata: {
    userId: owner,
    kind: "plan_pass",
    planId: "builder_weekly",
    usdAmountCents: "350",
  },
  customerId: null,
  subscriptionId: null,
  productId: null,
  paymentMethod: "card",
  amount: "3.50",
  currency: "USD",
}));
const grant = mock(async (_input: unknown) => outcome);
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => ({ user: { id: "user-test" } }),
}));
mock.module("@/lib/billing/bachs", () => ({ getCheckoutSession: checkout }));
mock.module("@/lib/billing/process-charge", () => ({
  processChargeSuccess: grant,
}));
mock.module("@/lib/billing/credit-ledger", () => ({
  getUserBillingState: async () => ({
    creditBalanceCents: 350,
    plan: "builder_weekly",
  }),
}));
const { GET } = await import("./route");

function get() {
  return GET(
    new Request(
      "https://example.test/api/billing/verify?checkout_id=checkout-1",
    ),
  );
}

beforeEach(() => {
  providerStatus = "completed";
  paymentStatus = "paid";
  chargeStatus = "succeeded";
  owner = "user-test";
  reference = "pass-reference";
  outcome = { credited: true, alreadyProcessed: false };
  checkout.mockClear();
  grant.mockClear();
});

test("pending and terminal nonpaid states do not grant", async () => {
  for (const status of ["open", "expired", "cancelled", "failed"]) {
    providerStatus = status;
    const result = await get();
    expect(await result.json()).toEqual({ status, credited: false });
  }
  expect(grant).not.toHaveBeenCalled();
});

test("only authenticated ownership and confirmed ledger state report success", async () => {
  owner = "other-user";
  expect((await get()).status).toBe(403);
  expect(grant).not.toHaveBeenCalled();
  owner = "user-test";
  outcome = { credited: false, alreadyProcessed: false };
  expect(await (await get()).json()).toEqual({
    status: "processing",
    credited: false,
  });
  outcome = { credited: true, alreadyProcessed: false };
  expect(await (await get()).json()).toMatchObject({
    status: "success",
    credited: true,
  });
  outcome = { credited: false, alreadyProcessed: true };
  expect(await (await get()).json()).toMatchObject({
    status: "success",
    credited: true,
  });
  expect(
    grant.mock.calls.every(([input]) => {
      const receipt = input as { reference: string; checkoutId: string };
      return (
        receipt.reference === "pass-reference" &&
        receipt.checkoutId === "checkout-1"
      );
    }),
  ).toBe(true);
});

test("missing stable reference is not credited under a different identifier", async () => {
  reference = null;
  expect(await (await get()).json()).toMatchObject({
    status: "processing",
    credited: false,
  });
  expect(grant).not.toHaveBeenCalled();
});

test("completed checkout with unpaid, underpaid or refunded payment cannot mint credits", async () => {
  for (const [payment, charge] of [
    ["unpaid", "open"],
    [null, null],
    ["paid", "underpaid"],
    ["paid", "accepted"],
    ["paid", "refunded"],
  ] as const) {
    paymentStatus = payment;
    chargeStatus = charge;
    expect(await (await get()).json()).toEqual({
      status: "processing",
      credited: false,
    });
  }
  expect(grant).not.toHaveBeenCalled();
});
