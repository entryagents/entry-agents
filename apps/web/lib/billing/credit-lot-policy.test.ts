import { describe, expect, test } from "bun:test";
import {
  allocateSpend,
  expiryForNewLot,
  FREE_CREDIT_TTL_DAYS,
  GIFTED_CREDIT_TTL_DAYS,
  PURCHASED_CREDIT_TTL_DAYS,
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

describe("allocateSpend (FEFO)", () => {
  test("spends earliest expiration date first regardless of credit kind", () => {
    const r = allocateSpend(
      [
        lot("g", "gifted", 300, 60),
        lot("f", "free", 100, 20),
        lot("p", "plan", 500, 2),
        lot("b", "purchased", 300, 10),
      ],
      850,
      now,
    );
    expect(r.takes).toEqual([
      { id: "p", cents: 500 },
      { id: "b", cents: 300 },
      { id: "f", cents: 50 },
    ]);
    expect(r.overflowCents).toBe(0);
  });

  test("breaks ties on equal expiration date: free -> plan -> gifted -> purchased", () => {
    const r = allocateSpend(
      [
        lot("b", "purchased", 10, 5),
        lot("g", "gifted", 10, 5),
        lot("p", "plan", 10, 5),
        lot("f", "free", 10, 5),
      ],
      40,
      now,
    );
    expect(r.takes.map((t) => t.id)).toEqual(["f", "p", "g", "b"]);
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

describe("expiry windows", () => {
  test("free is 30d, gifted is 90d, purchased Extra Credits never expire (36500d)", () => {
    expect(FREE_CREDIT_TTL_DAYS).toBe(30);
    expect(GIFTED_CREDIT_TTL_DAYS).toBe(90);
    expect(PURCHASED_CREDIT_TTL_DAYS).toBe(36_500);
    expect(expiryForNewLot("free", now).getTime() - now.getTime()).toBe(
      30 * day,
    );
    expect(expiryForNewLot("gifted", now).getTime() - now.getTime()).toBe(
      90 * day,
    );
    expect(expiryForNewLot("purchased", now).getTime() - now.getTime()).toBe(
      PURCHASED_CREDIT_TTL_DAYS * day,
    );
  });
});

describe("splitLegacyBalance", () => {
  test("never dumps unattributed remainder into free credit", () => {
    const seeds = splitLegacyBalance({
      balanceCents: 54943,
      planGrantBalanceCents: 11350,
      isPaidPlan: false,
      activeTopUps: [{ cents: 5500, at: now }],
      netGiftedCents: 27721,
      signupTrialCents: 100,
      userCreatedAt: now,
      planPeriodEnd: null,
      now,
    });
    expect(seeds.reduce((s, x) => s + x.cents, 0)).toBe(54943);
    const freeTotal = seeds
      .filter((s) => s.kind === "free")
      .reduce((s, x) => s + x.cents, 0);
    expect(freeTotal).toBe(100);
  });

  test("each top-up keeps its own 90-day date, oldest spent first", () => {
    const old = new Date(now.getTime() - 80 * day);
    const seeds = splitLegacyBalance({
      balanceCents: 150,
      planGrantBalanceCents: 0,
      isPaidPlan: false,
      activeTopUps: [
        { cents: 100, at: old },
        { cents: 100, at: now },
      ],
      netGiftedCents: 0,
      signupTrialCents: 0,
      userCreatedAt: old,
      planPeriodEnd: null,
      now,
    });
    const purchased = seeds.filter((s) => s.kind === "purchased");
    expect(purchased.map((s) => s.cents)).toEqual([100, 50]);
    expect(purchased[1]?.expiresAt.getTime()).toBe(
      old.getTime() + PURCHASED_CREDIT_TTL_DAYS * day,
    );
  });
});
