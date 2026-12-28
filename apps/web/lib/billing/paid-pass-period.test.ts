import { expect, test } from "bun:test";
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

test("recorded provider expiry wins only when its start matches a recorded cycle anchor", () => {
  const currentPeriodStart = "2026-02-15T11:00:00.000Z";
  const currentPeriodEnd = "2026-03-17T12:00:00.000Z";
  const full = resolvePaidPassPeriod({
    cadence: "monthly",
    billingCycleAnchor: currentPeriodStart,
    currentPeriodStart,
    currentPeriodEnd,
  });
  expect(full?.periodStart?.toISOString()).toBe(currentPeriodStart);
  expect(full?.periodEnd.toISOString()).toBe(currentPeriodEnd);
  const partial = resolvePaidPassPeriod({
    cadence: "monthly",
    currentPeriodEnd,
  });
  expect(partial).toBeNull();
  expect(
    resolvePaidPassPeriod({
      cadence: "monthly",
      currentPeriodStart,
      currentPeriodEnd,
    }),
  ).toBeNull();
  const anchoredPartial = resolvePaidPassPeriod({
    cadence: "monthly",
    billingCycleAnchor: currentPeriodStart,
    currentPeriodEnd,
  });
  expect(anchoredPartial?.periodEnd.toISOString()).toBe(
    "2026-03-15T11:00:00.000Z",
  );
});

test("unknown or free records do not synthesize a new period", () => {
  expect(resolvePaidPassPeriod({ cadence: "monthly" })).toBeNull();
  expect(
    resolvePaidPassPeriod({ cadence: "weekly", billingCycleAnchor: "invalid" }),
  ).toBeNull();
  expect(
    resolvePaidPassPeriod({
      cadence: "monthly",
      currentPeriodStart: "2026-03-01",
      currentPeriodEnd: "2026-02-01",
    }),
  ).toBeNull();
  expect(
    resolvePaidPassPeriod({
      cadence: "free",
      billingCycleAnchor: "2026-01-01",
      currentPeriodEnd: "2026-03-01",
    }),
  ).toBeNull();
});

test("a later recorded cycle anchor supersedes an older expired period", () => {
  const pass = resolvePaidPassPeriod({
    cadence: "monthly",
    billingCycleAnchor: "2026-04-01T00:00:00.000Z",
    currentPeriodStart: "2026-02-01",
    currentPeriodEnd: "2026-03-01",
  });
  expect(pass?.periodStart?.toISOString()).toBe("2026-04-01T00:00:00.000Z");
  expect(pass?.periodEnd.toISOString()).toBe("2026-05-01T00:00:00.000Z");
});

test("a newer manual monthly anchor overrides the previous weekly provider period even if they overlap", () => {
  const currentPeriodStart = "2026-12-13T01:36:40.540Z";
  const currentPeriodEnd = "2026-12-20T01:36:40.540Z";
  const billingCycleAnchor = "2026-12-20T01:23:46.403Z";
  const period = resolvePaidPassPeriod({
    cadence: "monthly",
    billingCycleAnchor,
    currentPeriodStart,
    currentPeriodEnd,
  });
  expect(period?.periodStart?.toISOString()).toBe(billingCycleAnchor);
  expect(period?.periodEnd.toISOString()).toBe("2027-01-20T01:23:46.403Z");
});

test("provider-announced next period without a new collection does not advance the pass", () => {
  const billingCycleAnchor = "2026-12-01T00:00:00.000Z";
  const period = resolvePaidPassPeriod({
    cadence: "monthly",
    billingCycleAnchor,
    currentPeriodStart: "2027-01-01T00:00:00.000Z",
    currentPeriodEnd: "2027-02-01T00:00:00.000Z",
  });
  expect(period?.periodStart?.toISOString()).toBe(billingCycleAnchor);
  expect(period?.periodEnd.toISOString()).toBe("2027-01-01T00:00:00.000Z");
});
