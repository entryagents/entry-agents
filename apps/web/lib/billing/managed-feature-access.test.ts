import { describe, expect, test } from "bun:test";
import { PLAN_IDS } from "./plans";
import {
  evaluateManagedFeatureAccess,
  type ManagedFeature,
} from "./managed-feature-access";

const features: ManagedFeature[] = ["automations", "prReviews"];
describe("managed plan feature entitlements", () => {
  for (const feature of features) {
    for (const plan of [...PLAN_IDS, "goat", "unknown", null]) {
      test(`${feature} / ${plan} follows paid entitlement`, () => {
        const expected = plan !== "free" && plan !== "unknown" && plan !== null;
        expect(evaluateManagedFeatureAccess({ feature, plan }).allowed).toBe(
          expected,
        );
        expect(
          evaluateManagedFeatureAccess({ feature, plan, isAdmin: true })
            .allowed,
        ).toBe(true);
      });
    }
    test(`${feature} / expired weekly and monthly plans denied, renewed plans allowed`, () => {
      for (const plan of PLAN_IDS.filter((id) => id !== "free")) {
        expect(
          evaluateManagedFeatureAccess({
            feature,
            plan,
            billingCycleAnchor: "2026-01-01",
            nowMs: Date.parse("2026-03-01"),
          }),
        ).toMatchObject({ allowed: false, code: "PLAN_UPGRADE_REQUIRED" });
        expect(
          evaluateManagedFeatureAccess({
            feature,
            plan,
            billingCycleAnchor: "2026-03-01",
            nowMs: Date.parse("2026-03-01"),
          }).allowed,
        ).toBe(true);
      }
    });
  }
});
