import { describe, expect, test } from "bun:test";
import { evaluateCreditUsageStage } from "./credit-alerts";

describe("evaluateCreditUsageStage", () => {
  test("returns null below 70% consumed", () => {
    expect(
      evaluateCreditUsageStage({ planId: "free", creditBalanceCents: 31 }),
    ).toBeNull();
    expect(
      evaluateCreditUsageStage({ planId: "entry", creditBalanceCents: 2000 }),
    ).toBeNull();
  });

  test("returns 70 when 70%-89% consumed", () => {
    expect(
      evaluateCreditUsageStage({ planId: "free", creditBalanceCents: 30 }),
    ).toBe(70);
    expect(
      evaluateCreditUsageStage({ planId: "free", creditBalanceCents: 11 }),
    ).toBe(70);
  });

  test("returns 90 when 90%-99% consumed", () => {
    expect(
      evaluateCreditUsageStage({ planId: "free", creditBalanceCents: 10 }),
    ).toBe(90);
    expect(
      evaluateCreditUsageStage({ planId: "free", creditBalanceCents: 1 }),
    ).toBe(90);
  });

  test("returns 100 when balance reaches 0 or below", () => {
    expect(
      evaluateCreditUsageStage({ planId: "free", creditBalanceCents: 0 }),
    ).toBe(100);
    expect(
      evaluateCreditUsageStage({ planId: "entry", creditBalanceCents: -5 }),
    ).toBe(100);
  });
});
