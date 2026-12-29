import { describe, expect, test } from "bun:test";
import {
  billingMeCacheKey,
  isBillingMeCacheKey,
  isBillingReceiptForAccount,
} from "../sidebar-billing-widget";
describe("account-scoped billing cache", () => {
  test("cache keys track the exact account and billing sync recognizes only those keys", () => {
    expect(billingMeCacheKey(undefined)).toBeNull();
    expect(billingMeCacheKey("account-a")).toEqual([
      "/api/billing/me",
      "account-a",
    ]);
    expect(billingMeCacheKey("account-b")).not.toEqual(
      billingMeCacheKey("account-a"),
    );
    expect(isBillingMeCacheKey(billingMeCacheKey("account-a"))).toBe(true);
    expect(isBillingMeCacheKey("/api/billing/me")).toBe(false);
    expect(isBillingMeCacheKey(["/api/billing/me", ""])).toBe(false);
    expect(isBillingMeCacheKey(["/api/auth/info", "account-a"])).toBe(false);
  });
  test("receipt requires matching current account and explicit supported currency", () => {
    expect(
      isBillingReceiptForAccount({ userId: "a", detectedCurrency: "NGN" }, "a"),
    ).toBe(true);
    expect(
      isBillingReceiptForAccount({ userId: "a", detectedCurrency: "USD" }, "a"),
    ).toBe(true);
    expect(
      isBillingReceiptForAccount({ userId: "a", detectedCurrency: "NGN" }, "b"),
    ).toBe(false);
    expect(
      isBillingReceiptForAccount(
        { userId: "a", detectedCurrency: "NGN" },
        undefined,
      ),
    ).toBe(false);
    expect(isBillingReceiptForAccount({ detectedCurrency: "NGN" }, "a")).toBe(
      false,
    );
    expect(
      isBillingReceiptForAccount({ userId: "a", detectedCurrency: "EUR" }, "a"),
    ).toBe(false);
    expect(isBillingReceiptForAccount(undefined, "a")).toBe(false);
  });
});
