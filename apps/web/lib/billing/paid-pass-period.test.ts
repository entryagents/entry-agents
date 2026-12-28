import { expect, test } from "bun:test";
import { shouldAutoRevertToFree } from "./plans";
import {
  resolveBillingPeriod,
  resolvePaidPassPeriod,
} from "./cycle-boundaries";

test("admin's legacy anchor no longer appears to renew on December 28", () => {
  const anchor = "2026-11-27T19:41:29.000Z";
  const before = "2026-12-27T18:00:00.000Z";
  const after = "2026-12-28T12:50:00.000Z";
  const oldBefore = resolveBillingPeriod({
    cadence: "monthly",
    billingAnchorAt: anchor,
    now: before,
  });
  const oldAfter = resolveBillingPeriod({
    cadence: "monthly",
    billingAnchorAt: anchor,
    now: after,
  });
  expect(oldBefore.periodEnd.toISOString()).toBe("2026-12-27T19:41:29.000Z");
  expect(
    Math.ceil(
      (oldAfter.periodEnd.getTime() - new Date(after).getTime()) / 86400000,
    ),
  ).toBe(31);
  const pass = resolvePaidPassPeriod({
    cadence: "monthly",
    billingCycleAnchor: anchor,
  });
  expect(pass?.periodStart?.toISOString()).toBe(anchor);
  expect(pass?.periodEnd.toISOString()).toBe("2026-12-27T19:41:29.000Z");
  expect(pass!.periodEnd.getTime()).toBeLessThan(new Date(after).getTime());
});

test("weekly and calendar monthly pass expiry is fixed in UTC", () => {
  for (const [cadence, anchor, end] of [
    ["weekly", "2026-03-07T10:00:00.000Z", "2026-03-14T10:00:00.000Z"],
    ["weekly", "2026-10-31T10:00:00.000Z", "2026-11-07T10:00:00.000Z"],
    ["monthly", "2026-01-31T14:30:00.000Z", "2026-02-28T14:30:00.000Z"],
    ["monthly", "2028-01-31T08:00:00.000Z", "2028-02-29T08:00:00.000Z"],
  ] as const) {
    expect(
      resolvePaidPassPeriod({
        cadence,
        billingCycleAnchor: anchor,
      })?.periodEnd.toISOString(),
    ).toBe(end);
  }
});

test("unknown or free records do not synthesize a new period", () => {
  expect(resolvePaidPassPeriod({ cadence: "monthly" })).toBeNull();
  expect(
    resolvePaidPassPeriod({ cadence: "weekly", billingCycleAnchor: "invalid" }),
  ).toBeNull();
  expect(
    resolvePaidPassPeriod({
      cadence: "free",
      billingCycleAnchor: "2026-01-01",
    }),
  ).toBeNull();
});

test("actual expiry enforcement and pass display use identical UTC date boundaries", () => {
  for (const [plan, cadence, anchor] of [
    ["sprint_weekly", "weekly", "2026-03-07T10:00:00.000Z"],
    ["entry", "monthly", "2026-01-31T14:30:00.000Z"],
    ["builder_monthly", "monthly", "2028-01-31T08:00:00.000Z"],
    ["sprint_monthly", "monthly", "2026-12-20T01:23:46.403Z"],
  ] as const) {
    const end = resolvePaidPassPeriod({
      cadence,
      billingCycleAnchor: anchor,
    })!.periodEnd.getTime();
    expect(shouldAutoRevertToFree(plan, anchor, end - 1)).toBe(false);
    expect(shouldAutoRevertToFree(plan, anchor, end)).toBe(false);
    expect(shouldAutoRevertToFree(plan, anchor, end + 1)).toBe(true);
  }
});
