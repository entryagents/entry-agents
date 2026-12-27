import { describe, expect, test } from "bun:test";
import { addOneCalendarMonth } from "./plans";
import {
  addAnchoredUtcMonths,
  buildSubscriptionCycleIdempotencyKey,
  computeWeeklyPacedSpendableCents,
  getActiveWeeklyPacingWindow,
  isSubscriptionStatusEligibleForGrant,
  resolveBillingPeriod,
  SEVEN_DAYS_MS,
} from "./cycle-boundaries";

describe("addAnchoredUtcMonths", () => {
  test("preserves month-end anchor across Jan 31 -> Feb 28/29 -> Mar 31 -> Apr 30", () => {
    const anchor2026 = new Date("2026-01-31T14:30:00.000Z"); // non-leap year
    expect(addAnchoredUtcMonths(anchor2026, 1).toISOString()).toBe(
      "2026-02-28T14:30:00.000Z",
    );
    expect(addAnchoredUtcMonths(anchor2026, 2).toISOString()).toBe(
      "2026-03-31T14:30:00.000Z",
    );
    expect(addAnchoredUtcMonths(anchor2026, 3).toISOString()).toBe(
      "2026-04-30T14:30:00.000Z",
    );

    const anchor2028 = new Date("2028-01-31T08:00:00.000Z"); // leap year
    expect(addAnchoredUtcMonths(anchor2028, 1).toISOString()).toBe(
      "2028-02-29T08:00:00.000Z",
    );
    expect(addAnchoredUtcMonths(anchor2028, 2).toISOString()).toBe(
      "2028-03-31T08:00:00.000Z",
    );
  });
});

describe("resolveBillingPeriod", () => {
  test("trusts authoritative Bachs UTC boundaries verbatim when valid", () => {
    const start = "2026-03-10T12:00:00.000Z";
    const end = "2026-04-10T12:00:00.000Z";
    const resolved = resolveBillingPeriod({
      cadence: "monthly",
      billingAnchorAt: "2026-01-01T00:00:00.000Z",
      bachs: { currentPeriodStart: start, currentPeriodEnd: end },
      now: "2026-03-20T00:00:00.000Z",
    });

    expect(resolved.source).toBe("bachs");
    expect(resolved.periodStart.toISOString()).toBe(start);
    expect(resolved.periodEnd.toISOString()).toBe(end);
  });

  test("computes exact DST-immune 168-hour weekly periods in UTC", () => {
    // Spans US spring-forward DST transition in March 2026; UTC must stay exact 7*86400s
    const anchor = new Date("2026-03-07T10:00:00.000Z");
    const resolved = resolveBillingPeriod({
      cadence: "weekly",
      billingAnchorAt: anchor,
      now: new Date("2026-03-10T10:00:00.000Z"),
    });

    expect(resolved.source).toBe("anchored");
    expect(resolved.periodEnd.getTime() - resolved.periodStart.getTime()).toBe(
      SEVEN_DAYS_MS,
    );
    expect(resolved.periodEnd.toISOString()).toBe("2026-03-14T10:00:00.000Z");
  });
});

describe("continuous 7-day weekly pacing inside a 31-day calendar month", () => {
  test("handles Days 29–31 as windowIndex 4 clamped to periodEnd", () => {
    const periodStart = new Date("2026-03-01T00:00:00.000Z");
    const periodEnd = new Date("2026-04-01T00:00:00.000Z");

    // Day 30 (March 30) -> windowIndex 4, clamped to April 1
    const win = getActiveWeeklyPacingWindow(
      periodStart,
      periodEnd,
      new Date("2026-03-30T12:00:00.000Z"),
    );
    expect(win.windowIndex).toBe(4);
    expect(win.isRemainderWindow).toBe(true);
    expect(win.windowStart.toISOString()).toBe("2026-03-29T00:00:00.000Z");
    expect(win.windowEnd.toISOString()).toBe("2026-04-01T00:00:00.000Z");

    // 50%-usage Builder user ($5.00 left in monthly pool) keeps spending up to $2.50 on Days 29-31
    expect(
      computeWeeklyPacedSpendableCents({
        weeklyLimitCents: 250,
        spentInActiveWeeklyWindowCents: 0,
        monthlyPoolRemainingCents: 500,
      }),
    ).toBe(250);

    // 100%-usage Builder user ($0 left by Day 28) gets $0 on Days 29-31
    expect(
      computeWeeklyPacedSpendableCents({
        weeklyLimitCents: 250,
        spentInActiveWeeklyWindowCents: 0,
        monthlyPoolRemainingCents: 0,
      }),
    ).toBe(0);
  });

  test("generates deterministic cycle idempotency keys and enforces status eligibility", () => {
    const k1 = buildSubscriptionCycleIdempotencyKey({
      subscriptionId: "sub_123",
      periodStart: "2026-03-01T00:00:00.000Z",
    });
    const k2 = buildSubscriptionCycleIdempotencyKey({
      subscriptionId: "sub_123",
      periodStart: new Date("2026-03-01T00:00:00.000Z"),
    });
    expect(k1).toBe(k2);
    expect(k1).toBe("sub_cycle:sub_123:2026-03-01T00:00:00.000Z");

    expect(isSubscriptionStatusEligibleForGrant("active")).toBe(true);
    expect(isSubscriptionStatusEligibleForGrant("trialing")).toBe(true);
    expect(isSubscriptionStatusEligibleForGrant("past_due")).toBe(false);
    expect(isSubscriptionStatusEligibleForGrant("unpaid")).toBe(false);
    expect(isSubscriptionStatusEligibleForGrant("canceled")).toBe(false);
  });
});

describe("one-time monthly pass calendar duration", () => {
  test.each([
    ["2026-01-31T14:30:00.000Z", "2026-02-28T14:30:00.000Z", 28],
    ["2028-01-31T14:30:00.000Z", "2028-02-29T14:30:00.000Z", 29],
    ["2026-04-01T14:30:00.000Z", "2026-05-01T14:30:00.000Z", 30],
    ["2026-03-01T14:30:00.000Z", "2026-04-01T14:30:00.000Z", 31],
  ] as const)("from %s expires %s (%i days)", (start, end, days) => {
    const expiration = addOneCalendarMonth(start);
    expect(expiration.toISOString()).toBe(end);
    expect((expiration.getTime() - Date.parse(start)) / 86_400_000).toBe(days);
  });
});
