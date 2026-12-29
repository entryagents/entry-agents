import { expect, mock, test } from "bun:test";

let failRoleLookup = true;
let anchor: Date | null = new Date("2026-11-27T19:41:29.000Z");
let plan = "entry";
const breakdown = {
  planCreditCents: 0,
  freeCreditCents: 0,
  purchasedCreditCents: 1234,
};
const loadReceipt = mock(async () => {
  if (failRoleLookup) throw new Error("Transient locked receipt read error");
  return {
    plan,
    billingCycleAnchor: anchor,
    creditBalanceCents: 1234,
    isAdmin: true,
    breakdown,
    ...userMeta,
  };
});
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => ({ user: { id: "admin-test" } }),
}));
const displayWindowTotals = mock((_owner: string, _receipt: unknown) => ({
  last5HoursCents: 0,
  last7DaysCents: 0,
  last30DaysCents: 0,
}));
mock.module("@/lib/billing/credit-ledger", () => ({
  getUserBillingReceipt: loadReceipt,
  getUsageWindowTotalsForBillingDisplay: displayWindowTotals,
}));
const userMeta = {
  billingAnchorAt: null,
  currentPeriodStart: null as Date | null,
  currentPeriodEnd: null as Date | null,
  subscriptionStatus: null,
  cancelAtPeriodEnd: false,
  autoStepDownOnOverflow: true,
};
const usageEvents = { userId: "usage-owner", createdAt: "usage-timestamp" };
mock.module("@/lib/db/schema", () => ({ usageEvents }));
const eq = mock((field: unknown, value: unknown) => ["eq", field, value]);
const gte = mock((field: unknown, value: unknown) => ["gte", field, value]);
mock.module("drizzle-orm", () => ({
  eq,
  gte,
  and: (...args: unknown[]) => args,
  sql: (parts: TemplateStringsArray) => parts.join(""),
}));
const dailyCount = mock(async (_predicate: unknown) => [{ count: 3 }]);
mock.module("@/lib/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: dailyCount,
      }),
    }),
  },
}));
const displaySandboxSummary = mock(
  async (_params: unknown, _breakdown: unknown) => null,
);
mock.module("@/lib/billing/sandbox-overflow-ledger", () => ({
  getUserSandboxUsageSummaryForBillingDisplay: displaySandboxSummary,
}));

const { GET } = await import("./route");

test("billing read fails closed when admin role verification fails; no expiry write", async () => {
  const result = await GET(new Request("https://entry.test/api/billing/me"));
  expect(result.status).toBe(503);
  expect(loadReceipt).toHaveBeenCalledTimes(1);
});

test("legacy administrator GET returns unchanged expired pass and retains admin access", async () => {
  failRoleLookup = false;
  const result = await GET(new Request("https://entry.test/api/billing/me"));
  expect(result.status).toBe(200);
  const body = await result.json();
  expect(body.userId).toBe("admin-test");
  expect(body.detectedCurrency).toBe("USD");
  expect(body.isAdmin).toBe(true);
  expect(body.plan).toBe("entry");
  expect(body.creditBalanceCents).toBe(1234);
  expect(body.planCreditCents).toBe(0);
  expect(body.billingCycleAnchor).toBe(anchor!.toISOString());
  expect(body.currentPeriodStart).toBe(anchor!.toISOString());
  expect(body.currentPeriodEnd).toBe("2026-12-27T19:41:29.000Z");
  expect(body.expiresAt).toBe("2026-12-27T19:41:29.000Z");
  expect(loadReceipt).toHaveBeenCalledWith("admin-test");
  expect(displayWindowTotals).toHaveBeenCalledWith(
    "admin-test",
    expect.objectContaining({ plan: "entry", billingCycleAnchor: anchor }),
  );
});

test("provider period-only webhook metadata never extends or shortens paid-pass display", async () => {
  failRoleLookup = false;
  anchor = new Date("2026-11-27T19:41:29.000Z");
  plan = "entry";
  // Created/updated webhook can advance end, retain old matching start,
  // omit start, or supply an earlier end without a new charge.
  for (const [start, end] of [
    ["2026-11-27T19:41:29.000Z", "2026-12-27T19:41:29.000Z"],
    ["2026-11-27T19:41:29.000Z", "2027-01-27T19:41:29.000Z"],
    [null, "2027-01-27T19:41:29.000Z"],
    ["2026-12-27T19:41:29.000Z", "2027-01-27T19:41:29.000Z"],
    ["2026-11-27T19:41:29.000Z", "2026-12-01T19:41:29.000Z"],
  ] as const) {
    userMeta.currentPeriodStart = start ? new Date(start) : null;
    userMeta.currentPeriodEnd = new Date(end);
    const result = await GET(new Request("https://entry.test/api/billing/me"));
    expect(result.status).toBe(200);
    const body = await result.json();
    expect(body.currentPeriodStart).toBe(anchor.toISOString());
    expect(body.currentPeriodEnd).toBe("2026-12-27T19:41:29.000Z");
    expect(body.expiresAt).toBe("2026-12-27T19:41:29.000Z");
  }
});

test("later manual monthly anchor overrides overlapping old weekly metadata", async () => {
  failRoleLookup = false;
  anchor = new Date("2026-12-20T01:23:46.403Z");
  plan = "sprint_monthly";
  userMeta.currentPeriodStart = new Date("2026-12-13T01:36:40.540Z");
  userMeta.currentPeriodEnd = new Date("2026-12-20T01:36:40.540Z");
  const result = await GET(new Request("https://entry.test/api/billing/me"));
  const body = await result.json();
  expect(body.currentPeriodStart).toBe(anchor.toISOString());
  expect(body.expiresAt).toBe("2027-01-20T01:23:46.403Z");
});

test("no cycle anchor means no known pass even if provider supplies full future metadata", async () => {
  failRoleLookup = false;
  anchor = null;
  plan = "entry";
  userMeta.currentPeriodStart = new Date("2026-12-27T19:41:29.000Z");
  userMeta.currentPeriodEnd = new Date("2027-01-27T19:41:29.000Z");
  const result = await GET(new Request("https://entry.test/api/billing/me"));
  const body = await result.json();
  expect(body.currentPeriodStart).toBeNull();
  expect(body.currentPeriodEnd).toBeNull();
  expect(body.expiresAt).toBeNull();
});

test("billing route shares the same breakdown with its display-only workspace projection", async () => {
  failRoleLookup = false;
  loadReceipt.mockClear();
  displaySandboxSummary.mockClear();
  const response = await GET(new Request("https://entry.test/api/billing/me"));
  expect(response.status).toBe(200);
  expect(loadReceipt).toHaveBeenCalledTimes(1);
  expect(displaySandboxSummary).toHaveBeenCalledTimes(1);
  const [params, snapshot] = displaySandboxSummary.mock.calls[0];
  expect(params).toMatchObject({ userId: "admin-test", isAdmin: true });
  expect(snapshot).toBe(breakdown);
});

test("billing quote currency and account identity are bound to authenticated response", async () => {
  failRoleLookup = false;
  const response = await GET(
    new Request("https://entry.test/api/billing/me", {
      headers: { "x-vercel-ip-country": "ng" },
    }),
  );
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.detectedCurrency).toBe("NGN");
  expect(body.userId).toBe("admin-test");
  expect(response.headers.get("Cache-Control")).toContain("private, no-store");
});

test("purchase racing an existing read cannot mix old plan and new grant balance", async () => {
  failRoleLookup = false;
  plan = "free";
  anchor = null;
  const purchasedAt = new Date("2026-12-28T12:00:00.000Z");
  loadReceipt.mockImplementationOnce(async () => ({
    plan: "builder_monthly",
    billingCycleAnchor: purchasedAt,
    creditBalanceCents: 1000,
    isAdmin: true,
    breakdown: {
      planCreditCents: 1000,
      freeCreditCents: 0,
      purchasedCreditCents: 0,
    },
    ...userMeta,
  }));
  const response = await GET(new Request("https://entry.test/api/billing/me"));
  const body = await response.json();
  expect(response.status).toBe(200);
  expect(body.plan).toBe("builder_monthly");
  expect(body.creditBalanceCents).toBe(1000);
  expect(body.planCreditCents).toBe(1000);
  expect(body.billingCycleAnchor).toBe(purchasedAt.toISOString());
});

test("Free plan daily prompt count reads only the authenticated user's UTC day", async () => {
  failRoleLookup = false;
  plan = "free";
  anchor = null;
  dailyCount.mockClear();
  const response = await GET(new Request("https://entry.test/api/billing/me"));
  const body = await response.json();
  expect(response.status).toBe(200);
  expect(body.dailyPromptLimit).toBe(5);
  expect(body.dailyPromptsUsed).toBe(3);
  expect(dailyCount).toHaveBeenCalledTimes(1);
  expect(eq).toHaveBeenCalledWith(usageEvents.userId, "admin-test");
  expect(gte).toHaveBeenCalledWith(usageEvents.createdAt, expect.any(Date));
  const dayStart = gte.mock.calls.at(-1)?.[1] as Date;
  expect(dayStart.toISOString().slice(11)).toBe("00:00:00.000Z");
});
