import { describe, expect, test } from "bun:test";
import {
  resolveUpgradeModalFromError,
  resolveUpgradeReasonForPlan,
} from "./use-upgrade-limit-modal";

describe("explicit upgrade controls", () => {
  test("specific account/sandbox codes retain correct plan route", () => {
    expect(
      resolveUpgradeModalFromError({
        planId: "builder_monthly",
        errorCode: "PLAN_WINDOW_LIMIT_REACHED",
      }),
    ).toBe("builder_limit");
    expect(
      resolveUpgradeModalFromError({
        planId: "plus",
        errorCode: "SANDBOX_CONCURRENCY_LIMIT_REACHED",
      }),
    ).toBe("sprint_weekly_or_vm_limit");
    expect(
      resolveUpgradeModalFromError({
        planId: "free",
        errorCode: "FREE_DAILY_LIMIT_REACHED",
      }),
    ).toBe("free_daily_limit");
    expect(
      resolveUpgradeModalFromError({
        planId: "free",
        errorCode: "SCALE_REQUIRED_FOR_HEAVY_VM",
      }),
    ).toBe("scale_heavy_vm");
    expect(
      resolveUpgradeModalFromError({
        planId: "entry",
        errorMessage: "PLAN_BALANCE_EXHAUSTED: No credit",
      }),
    ).toBe("builder_limit");
    expect(resolveUpgradeReasonForPlan("goat")).toBe("builder_limit");
  });
  test("ordinary or provider quota/credit/capacity messages cannot be treated as an account cap", () => {
    for (const errorMessage of [
      "Provider credit quota reached",
      "Concurrent upstream requests exceeded",
      "Sandbox hour response timed out",
      "Your upstream provider has reached a usage limit",
      "SANDBOX_CAPACITY_WAITING: waiting for sandbox",
    ])
      expect(
        resolveUpgradeModalFromError({
          planId: "builder_monthly",
          errorMessage,
        }),
      ).toBeNull();
  });
});
