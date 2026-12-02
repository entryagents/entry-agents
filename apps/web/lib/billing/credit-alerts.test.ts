import { describe, expect, test } from "bun:test";
import { evaluateCreditUsageStage } from "./credit-alerts";

describe("evaluateCreditUsageStage", () => {
  test("returns null whenever positive balance remains (no 70%/90% alerts)", () => {
    expect(
      evaluateCreditUsageStage({ planId: "free", creditBalanceCents: 30 }),
    ).toBeNull();
    expect(
      evaluateCreditUsageStage({ planId: "free", creditBalanceCents: 1 }),
    ).toBeNull();
    expect(
      evaluateCreditUsageStage({ planId: "entry", creditBalanceCents: 50 }),
    ).toBeNull();
  });

  test("returns 100 only when balance reaches 0 or below", () => {
    expect(
      evaluateCreditUsageStage({ planId: "free", creditBalanceCents: 0 }),
    ).toBe(100);
    expect(
      evaluateCreditUsageStage({ planId: "entry", creditBalanceCents: -5 }),
    ).toBe(100);
  });
});
