import { expect, test } from "bun:test";
import {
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
