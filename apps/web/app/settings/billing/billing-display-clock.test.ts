import { expect, test } from "bun:test";
import {
  expiredCreditReceiptKey,
  isCurrentMonthlyReceipt,
  needsExpiredPassRefresh,
  nextBillingBoundaryDelay,
} from "./billing-display-clock";

test("expiry wakes immediately after exact paid-pass boundary and requires authority, never invents Free", () => {
  const expiresAt = "2026-12-27T12:00:00.000Z";
  const paid = { plan: "builder_monthly", expiresAt };
  const end = Date.parse(expiresAt);
  expect(nextBillingBoundaryDelay(paid, end - 1)).toBe(2);
  expect(nextBillingBoundaryDelay(paid, end)).toBe(1);
  expect(needsExpiredPassRefresh(paid, end)).toBe(false);
  expect(needsExpiredPassRefresh(paid, end + 1)).toBe(true);
  expect(needsExpiredPassRefresh({ ...paid, isAdmin: true }, end + 1)).toBe(
    false,
  );
  expect(needsExpiredPassRefresh({ plan: "free", expiresAt }, end + 1)).toBe(
    false,
  );
});

test("month rollover invalidates stale receipt and account mismatch", () => {
  const report = {
    userId: "fixture-owner",
    start: "2026-12-01T00:00:00.000Z",
    end: "2027-01-01T00:00:00.000Z",
  };
  const end = Date.parse(report.end);
  expect(nextBillingBoundaryDelay({ plan: "free" }, end - 1)).toBe(1);
  expect(isCurrentMonthlyReceipt(report, "fixture-owner", end - 1)).toBe(true);
  expect(isCurrentMonthlyReceipt(report, "fixture-owner", end)).toBe(false);
  expect(isCurrentMonthlyReceipt(report, "other", end - 1)).toBe(false);
  expect(isCurrentMonthlyReceipt(undefined, undefined, end - 1)).toBe(false);
});

test("Free and gifted receipt expiry invalidates an otherwise matching balance without expiring the plan", () => {
  const freeExpiresAt = "2026-12-27T12:00:00.000Z";
  const giftedExpiresAt = "2026-12-27T13:00:00.000Z";
  const end = Date.parse(freeExpiresAt);
  const receipt = {
    plan: "free",
    freeCreditCents: 25,
    freeExpiresAt,
    giftedCreditCents: 40,
    giftedExpiresAt,
  };
  expect(needsExpiredPassRefresh(receipt, end + 1)).toBe(false);
  expect(expiredCreditReceiptKey(receipt, end - 1)).toBeNull();
  expect(expiredCreditReceiptKey(receipt, end)).toBe(`free:${end}`);
  expect(nextBillingBoundaryDelay(receipt, end - 5)).toBe(5);
  expect(nextBillingBoundaryDelay(receipt, end)).toBe(3600000);
  expect(expiredCreditReceiptKey(receipt, Date.parse(giftedExpiresAt))).toBe(
    `free:${end},gifted:${Date.parse(giftedExpiresAt)}`,
  );
  expect(
    expiredCreditReceiptKey(
      { ...receipt, freeCreditCents: 0, giftedCreditCents: 0 },
      end + 3600000,
    ),
  ).toBeNull();
  const paid = {
    ...receipt,
    plan: "builder_monthly",
    expiresAt: "2027-01-10T00:00:00.000Z",
  };
  expect(needsExpiredPassRefresh(paid, end)).toBe(false);
  expect(expiredCreditReceiptKey(paid, end)).toBe(`free:${end}`);
  expect(expiredCreditReceiptKey({ ...paid, isAdmin: true }, end)).toBe(
    `free:${end}`,
  );
  expect(
    expiredCreditReceiptKey({ ...receipt, freeCreditCents: 0 }, end),
  ).toBeNull();
  expect(
    expiredCreditReceiptKey({ ...receipt, freeExpiresAt: "invalid" }, end),
  ).toBeNull();
});

test("render-to-effect delay cannot skip an expiring credit or pass boundary", () => {
  const expiresAt = "2026-12-27T12:00:00.000Z";
  const end = Date.parse(expiresAt);
  const free = { plan: "free", freeCreditCents: 1, freeExpiresAt: expiresAt };
  expect(nextBillingBoundaryDelay(free, end - 10, end + 100)).toBe(1);
  expect(nextBillingBoundaryDelay(free, end - 10, end - 3)).toBe(3);
  expect(
    nextBillingBoundaryDelay(
      { plan: "builder_monthly", expiresAt },
      end - 1,
      end + 10,
    ),
  ).toBe(1);
});
