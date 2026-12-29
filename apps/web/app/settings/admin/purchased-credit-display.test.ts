import { expect, test } from "bun:test";
import { expiryForNewLot } from "@/lib/billing/credit-lot-policy";
import { isPurchasedExpirySentinel } from "./purchased-credit-display";

test("only recognizable purchased credit sentinel is omitted from expiry UI", () => {
  const created = new Date("2026-12-29T00:00:00Z");
  const receipt = {
    kind: "purchased",
    createdAt: created.toISOString(),
    expiresAt: expiryForNewLot("purchased", created).toISOString(),
  };
  expect(isPurchasedExpirySentinel(receipt)).toBe(true);
  expect(isPurchasedExpirySentinel({ ...receipt, kind: "gifted" })).toBe(false);
  expect(
    isPurchasedExpirySentinel({
      ...receipt,
      expiresAt: "2027-01-29T00:00:00Z",
    }),
  ).toBe(false);
  expect(isPurchasedExpirySentinel({ ...receipt, expiresAt: "invalid" })).toBe(
    false,
  );
});
