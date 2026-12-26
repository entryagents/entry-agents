import { describe, expect, test } from "bun:test";
import { formatUpgradePrice, getUpgradeOffer } from "./upgrade-limit-modal";
import { PLAN_CATALOG } from "@/lib/billing/plans";

describe("upgrade offer catalog", () => {
  test("offers both exact configured Sprint passes in USD and NGN", () => {
    const offer = getUpgradeOffer("free_daily_limit");
    expect(offer.weekly).toBe(PLAN_CATALOG.sprint_weekly);
    expect(offer.monthly).toBe(PLAN_CATALOG.sprint_monthly);
    expect(formatUpgradePrice(offer.weekly.id, "NGN")).toBe("₦2,000");
    expect(formatUpgradePrice(offer.weekly.id, "USD")).toBe("$1.50");
    expect(formatUpgradePrice(offer.monthly.id, "NGN")).toBe("₦5,400");
  });
  test("next tier is Builder or Scale and never implies another higher tier for Scale", () => {
    expect(getUpgradeOffer("sprint_weekly_or_vm_limit").monthly.id).toBe(
      "builder_monthly",
    );
    expect(getUpgradeOffer("builder_limit").monthly.id).toBe("scale_monthly");
    expect(getUpgradeOffer("scale_heavy_vm").weekly.id).toBe("scale_weekly");
    expect(getUpgradeOffer("scale_limit").hasHigherTier).toBe(false);
  });
});
