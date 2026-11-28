import { describe, expect, test } from "bun:test";
import {
  allocateSpend,
  expiryForNewLot,
  type SpendableLot,
  splitLegacyBalance,
} from "./credit-lot-policy";

const now = new Date("2026-01-01T00:00:00Z");
const day = 86_400_000;
const lot = (
  id: string,
  kind: SpendableLot["kind"],
  cents: number,
  days: number,
): SpendableLot => ({
  id,
  kind,
  remainingCents: cents,
  expiresAt: new Date(now.getTime() + days * day),
  createdAt: now,
});

describe("allocateSpend", () => {
  test("free first even when other lots expire sooner", () => {
    const r = allocateSpend(
      [lot("p", "plan", 500, 2), lot("f", "free", 100, 20)],
      150,
      now,
    );
    expect(r.takes).toEqual([
      { id: "f", cents: 100 },
      { id: "p", cents: 50 },
    ]);
  });

  test("soonest expiry first after free", () => {
    const r = allocateSpend(
      [
        lot("g", "gifted", 300, 60),
        lot("p", "plan", 300, 10),
        lot("b", "purchased", 300, 30),
      ],
      700,
      now,
    );
    expect(r.takes.map((t) => t.id)).toEqual(["p", "b", "g"]);
    expect(r.takes[2]?.cents).toBe(100);
  });

  test("ties go plan, gifted, purchased", () => {
    const r = allocateSpend(
      [
        lot("b", "purchased", 10, 5),
        lot("g", "gifted", 10, 5),
        lot("p", "plan", 10, 5),
      ],
      30,
      now,
    );
    expect(r.takes.map((t) => t.id)).toEqual(["p", "g", "b"]);
  });

  test("skips expired lots and reports overflow", () => {
    const r = allocateSpend(
      [lot("x", "gifted", 100, -1), lot("y", "plan", 40, 5)],
      100,
      now,
    );
    expect(r.takes).toEqual([{ id: "y", cents: 40 }]);
    expect(r.overflowCents).toBe(60);
  });
});

describe("splitLegacyBalance", () => {
  test("splits into lots that sum to the balance", () => {
    const seeds = splitLegacyBalance({
      balanceCents: 54943,
      planGrantBalanceCents: 11350,
      isPaidPlan: true,
      activeTopUpCents: 5500,
      latestTopUpAt: now,
      netGiftedCents: 27721,
      signupTrialCents: 100,
      userCreatedAt: new Date("2025-01-01T00:00:00Z"),
      planPeriodEnd: expiryForNewLot("free", now),
      now,
    });
    expect(seeds.reduce((s, x) => s + x.cents, 0)).toBe(54943);
    expect(
      seeds.every((s) => s.expiresAt.getTime() >= now.getTime() + 14 * day),
    ).toBe(true);
  });
});
