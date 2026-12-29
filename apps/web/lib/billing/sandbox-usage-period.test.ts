import { expect, test } from "bun:test";
import {
  resolveFreeSandboxAnchor,
  resolveSandboxUsagePeriod,
} from "./cycle-boundaries";

test("new pass excludes old monthly or provider-period allowance", () => {
  const result = resolveSandboxUsagePeriod({
    cadence: "monthly",
    billingCycleAnchor: "2026-12-29T13:00:00Z",
    billingAnchorAt: "2026-12-22T13:00:00Z",
    now: "2026-12-29T17:00:00Z",
  });
  expect(result.periodStart.toISOString()).toBe("2026-12-29T13:00:00.000Z");
  expect(result.periodEnd.toISOString()).toBe("2027-01-29T13:00:00.000Z");
  expect(new Date("2026-12-27T15:00:00Z") < result.periodStart).toBe(true);
});

test("expired weekly/monthly paid periods do not manufacture renewal", () => {
  const weekly = resolveSandboxUsagePeriod({
    cadence: "weekly",
    billingCycleAnchor: "2026-12-21T10:00:00Z",
    now: "2026-12-29T10:00:00Z",
  });
  expect(weekly.periodEnd.toISOString()).toBe("2026-12-28T10:00:00.000Z");
  const monthly = resolveSandboxUsagePeriod({
    cadence: "monthly",
    billingCycleAnchor: "2026-01-31T10:00:00Z",
    now: "2026-03-03T10:00:00Z",
  });
  expect(monthly.periodEnd.toISOString()).toBe("2026-02-28T10:00:00.000Z");
});

test("actual renewal or replacement advances only on a new recorded paid anchor", () => {
  const first = resolveSandboxUsagePeriod({
    cadence: "weekly",
    billingCycleAnchor: "2026-12-22T13:00:00Z",
    now: "2026-12-29T13:00:00Z",
  });
  const next = resolveSandboxUsagePeriod({
    cadence: "weekly",
    billingCycleAnchor: "2026-12-29T13:00:00Z",
    billingAnchorAt: "2026-12-22T13:00:00Z",
    now: "2026-12-29T13:00:00Z",
  });
  expect(first.periodEnd).toEqual(next.periodStart);
  expect(next.periodEnd.toISOString()).toBe("2027-01-05T13:00:00.000Z");
});

test("free preserves anchored pacing without attaching a paid entitlement", () => {
  const period = resolveSandboxUsagePeriod({
    cadence: "free",
    billingAnchorAt: "2026-11-23T00:00:00Z",
    now: "2026-12-29T13:00:00Z",
  });
  expect(period.periodStart.toISOString()).toBe("2026-12-23T00:00:00.000Z");
  expect(period.periodEnd.toISOString()).toBe("2027-01-23T00:00:00.000Z");
});

test("new Free epoch excludes the ended paid pass and remains fixed on retry", () => {
  const anchor = resolveFreeSandboxAnchor({
    accountCreatedAt: "2026-11-22T00:00:00Z",
    billingAnchorAt: "2026-12-22T00:00:00Z",
    lastPaidPassEndedAt: "2026-12-29T00:00:00Z",
    now: "2026-12-29T13:00:00Z",
  });
  expect(anchor.toISOString()).toBe("2026-12-29T00:00:00.000Z");
  for (const now of ["2026-12-29T14:00:00Z", "2026-12-30T00:00:00Z"]) {
    const period = resolveSandboxUsagePeriod({
      cadence: "free",
      billingAnchorAt: anchor,
      now,
    });
    expect(period.periodStart).toEqual(anchor);
  }
});
test("a never-paid Free account without a billing anchor uses its real creation epoch", () => {
  const anchor = resolveFreeSandboxAnchor({
    accountCreatedAt: "2026-12-11T00:00:00Z",
    now: "2026-12-29T00:00:00Z",
  });
  expect(anchor.toISOString()).toBe("2026-12-11T00:00:00.000Z");
});
