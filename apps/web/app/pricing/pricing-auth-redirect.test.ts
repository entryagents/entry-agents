import { describe, expect, it } from "bun:test";
import { ACTIVE_PLAN_IDS, PLAN_CATALOG } from "@/lib/billing/plans";
import {
  buildPricingLoginRedirectUrl,
  classifyBillingAuthResponse,
  isPaidPricingPlanId,
  parsePricingSubscribeIntent,
  type PricingCurrency,
} from "./pricing-auth-redirect";

describe("pricing-auth-redirect", () => {
  for (const planId of ACTIVE_PLAN_IDS.filter(isPaidPricingPlanId)) {
    for (const currency of ["NGN", "USD"] as PricingCurrency[]) {
      it(`preserves ${planId} / ${currency} through login navigation`, () => {
        const login = new URL(
          buildPricingLoginRedirectUrl(planId, currency),
          "https://entry.test",
        );
        const callback = new URL(login.searchParams.get("next")!, login.origin);
        expect(callback.pathname).toBe("/pricing");
        expect(parsePricingSubscribeIntent(callback.search)).toEqual({
          planId,
          currency,
          cadence:
            PLAN_CATALOG[planId].cadence === "weekly" ? "weekly" : "monthly",
        });
      });
    }
  }

  it("rejects retired, free, unknown and prototype IDs without silently switching to another paid plan", () => {
    for (const plan of ["plus", "entry", "free", "toString", "invalid"]) {
      expect(buildPricingLoginRedirectUrl(plan, "NGN")).toBe(
        "/login?next=%2Fpricing",
      );
      expect(
        parsePricingSubscribeIntent(`?subscribe=${plan}&currency=NGN`),
      ).toEqual({ planId: null, currency: null, cadence: null });
    }
  });

  it("does not restore invalid currency", () => {
    expect(
      parsePricingSubscribeIntent("?subscribe=builder_weekly&currency=BTC"),
    ).toEqual({ planId: "builder_weekly", currency: null, cadence: "weekly" });
  });

  it("distinguishes signed-out and unavailable from authenticated", () => {
    expect(classifyBillingAuthResponse(401)).toBe("signed-out");
    expect(classifyBillingAuthResponse(200)).toBe("authenticated");
    for (const status of [403, 404, 429, 500, 503])
      expect(classifyBillingAuthResponse(status)).toBe("unavailable");
  });
});
