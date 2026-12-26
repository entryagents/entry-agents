import { describe, expect, test } from "bun:test";
import {
  resolveUpgradeModalFromError,
  getAutomaticUpgradeCode,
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
        errorCode: "PLAN_BALANCE_EXHAUSTED",
      }),
    ).toBe("builder_limit");
    expect(resolveUpgradeReasonForPlan("goat")).toBe("builder_limit");
  });
  test("existing Scale users never get redirected to a free or lower plan offer", () => {
    expect(resolveUpgradeReasonForPlan("scale_monthly")).toBe("scale_limit");
    expect(resolveUpgradeReasonForPlan("max")).toBe("scale_limit");
    expect(
      resolveUpgradeModalFromError({
        planId: "scale_weekly",
        errorCode: "PLAN_BALANCE_EXHAUSTED",
      }),
    ).toBe("scale_limit");
  });
  test("only current trusted typed account actions can open an offer automatically", () => {
    expect(getAutomaticUpgradeCode("PLAN_BALANCE_EXHAUSTED")).toBe(
      "PLAN_BALANCE_EXHAUSTED",
    );
    expect(getAutomaticUpgradeCode("SANDBOX_CAP_REACHED")).toBe(
      "SANDBOX_CAP_REACHED",
    );
    expect(
      getAutomaticUpgradeCode("SANDBOX_CONCURRENCY_LIMIT_REACHED"),
    ).toBeNull();
    expect(
      getAutomaticUpgradeCode(
        "PLAN_BALANCE_EXHAUSTED: unrelated provider credit",
      ),
    ).toBeNull();
  });
  test("ordinary or provider quota/credit/capacity messages cannot be treated as an account cap", () => {
    for (const errorMessage of [
      "Provider credit quota reached",
      "Concurrent upstream requests exceeded",
      "Sandbox hour response timed out",
      "Your upstream provider has reached a usage limit",
      "SANDBOX_CAPACITY_WAITING: waiting for sandbox",
      "PLAN_BALANCE_EXHAUSTED: provider returned misleading text",
      "FREE_DAILY_LIMIT_REACHED: provider returned misleading text",
      "SCALE_REQUIRED_FOR_HEAVY_VM: provider returned misleading text",
    ])
      expect(
        resolveUpgradeModalFromError({
          planId: "builder_monthly",
          errorMessage,
        }),
      ).toBeNull();
  });
});
