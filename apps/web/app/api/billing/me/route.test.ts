import { expect, mock, test } from "bun:test";

let failRoleLookup = true;
const anchor = new Date("2026-11-27T19:41:29.000Z");
const expire = mock(async () => ({
  plan: "entry",
  billingCycleAnchor: anchor,
  creditBalanceCents: 1234,
}));
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => ({ user: { id: "admin-test" } }),
}));
mock.module("@/lib/db/users", () => ({
  isUserAdmin: async () => {
    if (failRoleLookup) throw new Error("Transient role read error");
    return true;
  },
}));
mock.module("@/lib/billing/credit-ledger", () => ({
  enforcePlanExpiry: expire,
  getUsageWindowTotals: () => ({
    last5HoursCents: 0,
    last7DaysCents: 0,
    last30DaysCents: 0,
  }),
  getUserCreditBreakdown: () => ({
    planCreditCents: 0,
    freeCreditCents: 0,
    purchasedCreditCents: 1234,
  }),
}));
const userMeta = {
  billingAnchorAt: null,
  currentPeriodStart: null,
  currentPeriodEnd: null,
  subscriptionStatus: null,
  cancelAtPeriodEnd: false,
  autoStepDownOnOverflow: true,
};
mock.module("@/lib/db/schema", () => ({ users: { id: {} } }));
mock.module("drizzle-orm", () => ({ eq: () => ({}) }));
mock.module("@/lib/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => [userMeta] }),
      }),
    }),
  },
}));
mock.module("@/lib/billing/sandbox-overflow-ledger", () => ({
  getUserSandboxUsageSummary: async () => null,
}));

const { GET } = await import("./route");

test("billing read fails closed when admin role verification fails; no expiry write", async () => {
  const result = await GET(new Request("https://entry.test/api/billing/me"));
  expect(result.status).toBe(503);
  expect(expire).not.toHaveBeenCalled();
});

test("legacy administrator GET returns unchanged expired pass and retains admin access", async () => {
  failRoleLookup = false;
  const result = await GET(new Request("https://entry.test/api/billing/me"));
  expect(result.status).toBe(200);
  const body = await result.json();
  expect(body.isAdmin).toBe(true);
  expect(body.plan).toBe("entry");
  expect(body.creditBalanceCents).toBe(1234);
  expect(body.planCreditCents).toBe(0);
  expect(body.billingCycleAnchor).toBe(anchor.toISOString());
  expect(body.currentPeriodStart).toBe(anchor.toISOString());
  expect(body.currentPeriodEnd).toBe("2026-12-27T19:41:29.000Z");
  expect(body.expiresAt).toBe("2026-12-27T19:41:29.000Z");
  expect(expire).toHaveBeenCalledWith("admin-test", { isAdmin: true });
});
