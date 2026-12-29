import { beforeEach, expect, mock, test } from "bun:test";
import * as schema from "@/lib/db/schema";
import * as realPlans from "@/lib/billing/plans";
import * as realBachs from "@/lib/billing/bachs";
import * as realLedger from "@/lib/billing/credit-ledger";

const events = new Set<string>();
const patches: Record<string, unknown>[] = [];
const operations: string[] = [];
let owners: {
  id: string;
  plan: string;
  billingSubscriptionCode: string | null;
  billingCycleAnchor: Date;
  currentPeriodEnd: Date;
}[] = [];
const current = {
  id: "owner",
  plan: "scale_monthly",
  billingSubscriptionCode: "sub-current",
  billingCycleAnchor: new Date("2026-12-29T00:00:00Z"),
  currentPeriodEnd: new Date("2027-01-29T00:00:00Z"),
};
mock.module("@/lib/billing/bachs", () => ({
  ...realBachs,
  verifyBachsSignature: () => true,
}));
mock.module("@/lib/billing/plans", () => ({
  ...realPlans,
  resolvePlanForProductId: () => "scale_monthly",
}));
mock.module("@/lib/billing/credit-ledger", () => ({
  ...realLedger,
  downgradeToFreeOnSubscriptionEnd: async () => {
    throw new Error("unexpected terminal mutation");
  },
}));
mock.module("@/lib/billing/process-charge", () => ({
  processChargeSuccess: async () => {
    throw new Error("status event must not fulfill payment");
  },
}));
mock.module("@/lib/db/client", () => ({
  db: {
    transaction: async (work: (tx: unknown) => Promise<unknown>) =>
      work({
        select: () => ({
          from: (table: unknown) => {
            expect(table).toBe(schema.users);
            return {
              where: () => ({
                orderBy: () => ({
                  limit: () => ({
                    for: async (mode: string) => {
                      expect(mode).toBe("update");
                      operations.push("owner-lock");
                      return owners;
                    },
                  }),
                }),
              }),
            };
          },
        }),
        insert: (table: unknown) => {
          expect(table).toBe(schema.billingWebhookEvents);
          return {
            values: (value: { id: string; eventKey: string }) => ({
              onConflictDoNothing: () => ({
                returning: async () => {
                  operations.push("receipt");
                  if (events.has(value.eventKey)) return [];
                  events.add(value.eventKey);
                  return [{ id: value.id }];
                },
              }),
            }),
          };
        },
        update: (table: unknown) => {
          expect(table).toBe(schema.users);
          return {
            set: (patch: Record<string, unknown>) => ({
              where: async () => {
                operations.push("patch");
                patches.push(patch);
              },
            }),
          };
        },
      }),
  },
}));

const { POST } = await import("./route");
const payload = {
  subscription_id: "sub-current",
  customer: { id: "customer" },
  product_id: "product",
  status: "active",
  current_period_start: "2026-12-29T00:00:00Z",
  current_period_end: "2027-01-29T00:00:00Z",
  cancel_at_period_end: true,
};
function request(type: string, data = payload, id = "evt-1") {
  return new Request("http://fixture.local/api/billing/webhook", {
    method: "POST",
    body: JSON.stringify({ id, type, data }),
  });
}
beforeEach(() => {
  events.clear();
  operations.length = 0;
  patches.length = 0;
  owners = [{ ...current }];
});
test.each(["customer.subscription.created", "customer.subscription.updated"])(
  "%s cannot rebind a replacement one-time pass",
  async (type) => {
    owners = [{ ...current, billingSubscriptionCode: null }];
    expect((await POST(request(type))).status).toBe(200);
    expect(operations).toEqual(["owner-lock", "receipt"]);
    expect(patches).toHaveLength(0);
    expect(events.size).toBe(1);
  },
);
test("delayed old-period subscription event is recorded but does not update entitlement", async () => {
  const data = { ...payload, current_period_start: "2026-12-22T00:00:00Z" };
  expect(
    (await POST(request("customer.subscription.updated", data))).status,
  ).toBe(200);
  expect(patches).toHaveLength(0);
  expect(events.size).toBe(1);
});
test("an exact current paid subscription only records status, idempotently", async () => {
  const req = () => request("customer.subscription.updated");
  expect((await POST(req())).status).toBe(200);
  expect((await POST(req())).status).toBe(200);
  expect(operations).toEqual([
    "owner-lock",
    "receipt",
    "patch",
    "owner-lock",
    "receipt",
  ]);
  expect(patches).toEqual([
    { subscriptionStatus: "active", cancelAtPeriodEnd: true },
  ]);
});
test("an ambiguous billing customer is not mutated", async () => {
  owners = [{ ...current }, { ...current, id: "foreign-owner" }];
  expect((await POST(request("customer.subscription.updated"))).status).toBe(
    200,
  );
  expect(patches).toHaveLength(0);
  expect(events.size).toBe(1);
});
