import { beforeEach, describe, expect, mock, test } from "bun:test";
import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { PLAN_CATALOG } from "./plans";

mock.module("server-only", () => ({}));
const dialect = new PgDialect();
const events = new Map<string, { eventType: string }>();
const grantRows: Array<{ type: string; amountCents: number }> = [];
const grants: Array<{ cents: number; plan?: string }> = [];
let locked = false;
let balance = 0;
let tail: Promise<unknown> = Promise.resolve();

const tx = {
  select: (fields: Record<string, unknown>) => ({
    from: (table: Parameters<typeof getTableName>[0]) => {
      const name = getTableName(table);
      return {
        where: (condition: SQL) => {
          if (name === "users" && "id" in fields) {
            return {
              for: async (mode: string) => {
                expect(mode).toBe("update");
                locked = true;
                return [{ id: "user" }];
              },
            };
          }
          if (name === "billing_webhook_events") {
            expect(locked).toBe(true);
            const keys = dialect
              .sqlToQuery(condition)
              .params.filter((p): p is string => typeof p === "string");
            return Promise.resolve(
              keys
                .filter((key) => events.has(key))
                .map((eventKey) => ({ eventKey })),
            );
          }
          if (name === "users" && "billingAnchorAt" in fields) {
            return { limit: async () => [{ billingAnchorAt: null }] };
          }
          throw new Error(`Unexpected select ${name}`);
        },
      };
    },
  }),
  update: () => ({
    set: () => ({
      where: () => ({
        returning: async () => [{ creditBalanceCents: balance }],
      }),
    }),
  }),
  insert: (table: Parameters<typeof getTableName>[0]) => ({
    values: (
      value: Record<string, unknown> | Array<Record<string, unknown>>,
    ) => {
      const name = getTableName(table);
      const values = Array.isArray(value) ? value : [value];
      if (name === "credit_transactions") {
        grantRows.push(
          ...values.map((row) => ({
            type: String(row.type),
            amountCents: Number(row.amountCents),
          })),
        );
      } else if (name === "billing_webhook_events") {
        for (const row of values) {
          const key = String(row.eventKey);
          if (events.has(key)) throw new Error("duplicate key");
          events.set(key, { eventType: String(row.eventType) });
        }
      } else {
        throw new Error(`Unexpected insert ${name}`);
      }
      return Object.assign(Promise.resolve(), {
        onConflictDoNothing: async () => {},
      });
    },
  }),
};

mock.module("@/lib/db/client", () => ({
  db: {
    transaction: (fn: (transaction: typeof tx) => Promise<unknown>) => {
      const next = tail.then(async () => {
        locked = false;
        return fn(tx);
      });
      tail = next.catch(() => {});
      return next;
    },
  },
}));
mock.module("@/lib/billing/credit-ledger", () => ({
  findUserIdByBillingCustomerCode: async () => null,
}));
mock.module("@/lib/billing/credit-lots", () => ({
  prepareLots: async () => ({
    balanceCents: balance,
    plan: "free",
    billingCycleAnchor: null,
  }),
  addLot: async (
    _tx: unknown,
    _userId: string,
    lot: { cents: number; plan?: string },
  ) => {
    expect(locked).toBe(true);
    grants.push({ cents: lot.cents, plan: lot.plan });
    balance += lot.cents;
  },
  expirePlanLots: async () => ({ balanceCents: balance }),
}));
mock.module("@/lib/sandbox/upgrade-reconcile", () => ({
  reconcileUserSandboxesOnPlanUpgrade: async () => {},
}));
mock.module("@/lib/email/client", () => ({
  sendCreditTopupReceiptEmail: async () => {},
  sendSubscriptionConfirmedEmail: async () => {},
}));

const { processChargeSuccess } = await import("./process-charge");

const payment = {
  reference: "topup-user",
  checkoutId: "chk_one",
  customerId: null,
  metadataUserId: "user",
  metadataKind: "topup",
  metadataPlanId: null,
  metadataUsdAmountCents: 500,
  productId: null,
  fallbackAmountCents: 500,
};

beforeEach(() => {
  events.clear();
  grantRows.length = 0;
  grants.length = 0;
  balance = 0;
  locked = false;
});

describe("transactional one-time payment alias fulfillment", () => {
  test("webhook fallback first and callback later mint one wallet top-up", async () => {
    expect(
      await processChargeSuccess({ ...payment, reference: "chk_one" }),
    ).toEqual({ credited: true, alreadyProcessed: false });
    expect(await processChargeSuccess(payment)).toEqual({
      credited: false,
      alreadyProcessed: true,
    });
    expect(grantRows).toEqual([{ type: "topup", amountCents: 500 }]);
    expect(grants).toHaveLength(1);
    expect(events.get("collection.succeeded:topup-user")?.eventType).toBe(
      "collection.alias",
    );
  });
  test("callback first and concurrent webhook fallback also mint just once", async () => {
    const results = await Promise.all([
      processChargeSuccess(payment),
      processChargeSuccess({ ...payment, reference: "chk_one" }),
    ]);
    expect(results.filter((r) => r.credited)).toHaveLength(1);
    expect(grantRows).toHaveLength(1);
    expect(grants).toHaveLength(1);
    expect(events.get("collection.succeeded:chk_one")?.eventType).toBe(
      "collection.alias",
    );
  });
  test("separate paid checkouts still get separate wallet grants", async () => {
    await processChargeSuccess(payment);
    await processChargeSuccess({
      ...payment,
      reference: "other",
      checkoutId: "chk_two",
    });
    expect(grantRows).toHaveLength(2);
    expect(balance).toBe(1000);
  });
  test("one-time pass uses the purchased exact plan even if a shared product ID appears", async () => {
    const plan = PLAN_CATALOG.sprint_monthly;
    await processChargeSuccess({
      ...payment,
      reference: "pass-user",
      metadataKind: "plan_pass",
      metadataPlanId: plan.id,
      metadataUsdAmountCents: plan.priceUsdCents,
      productId: PLAN_CATALOG.sprint_weekly.bachsProductId,
    });
    expect(grants[0]).toEqual({ cents: plan.creditGrantCents, plan: plan.id });
    expect(grantRows[0]).toEqual({
      type: "subscription_grant",
      amountCents: plan.creditGrantCents,
    });
  });
  test("malformed amount never reaches integer wallet ledger", async () => {
    for (const invalid of [NaN, Infinity, 1.5, 2_147_483_648]) {
      await expect(
        processChargeSuccess({ ...payment, metadataUsdAmountCents: invalid }),
      ).rejects.toThrow("Unpriced top-up");
    }
    expect(grants).toHaveLength(0);
  });
});
