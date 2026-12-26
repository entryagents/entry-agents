import { expect, mock, test } from "bun:test";

const expire = mock(async () => null);
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => ({ user: { id: "admin-test" } }),
}));
mock.module("@/lib/db/users", () => ({
  isUserAdmin: async () => {
    throw new Error("Transient role read error");
  },
}));
mock.module("@/lib/billing/credit-ledger", () => ({
  enforcePlanExpiry: expire,
  getUsageWindowTotals: () => {},
  getUserCreditBreakdown: () => {},
}));
const { GET } = await import("./route");

test("billing read fails closed when admin role verification fails; no expiry write", async () => {
  const result = await GET(new Request("https://entry.test/api/billing/me"));
  expect(result.status).toBe(503);
  expect(expire).not.toHaveBeenCalled();
});
