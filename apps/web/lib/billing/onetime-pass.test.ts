import { describe, expect, test } from "bun:test";
import {
  PLAN_CATALOG,
  localCurrencyOptionsForPlan,
  resolvePlanNairaPrice,
} from "./plans";
import { aggregatePaymentTelemetry } from "../admin/payment-telemetry-model";

describe("one-time pass Naira pricing", () => {
  test("all active paid plans have clean rounded Naira prices", () => {
    expect(resolvePlanNairaPrice("sprint_weekly", 150)).toBe(2000);
    expect(resolvePlanNairaPrice("sprint_monthly", 400)).toBe(5400);
    expect(resolvePlanNairaPrice("builder_weekly", 350)).toBe(4700);
    expect(resolvePlanNairaPrice("builder_monthly", 1000)).toBe(13500);
    expect(resolvePlanNairaPrice("scale_weekly", 800)).toBe(10800);
    expect(resolvePlanNairaPrice("scale_monthly", 2500)).toBe(33500);
  });

  test("localCurrencyOptionsForPlan locks exact NGN string matching Pricing page", () => {
    const opts = localCurrencyOptionsForPlan(PLAN_CATALOG.builder_monthly);
    expect(opts.NGN).toBe("13500.00");
    expect(Number(opts.GHS)).toBeGreaterThan(0);
    expect(Number(opts.KES)).toBeGreaterThan(0);
  });
});

describe("admin payment telemetry aggregation", () => {
  test("groups completed payments by currency, payment method, and purchase kind", () => {
    const users = new Map([
      ["u1", { username: "ada", email: "ada@example.com" }],
      ["u2", { username: "tunde", email: "tunde@example.com" }],
    ]);

    const telemetry = aggregatePaymentTelemetry(
      [
        {
          id: "e1",
          createdAt: "2026-12-13T00:10:00Z",
          payload: {
            reference: "pass_sprint_monthly_u1_abc",
            metadataUserId: "u1",
            metadataKind: "plan_pass",
            metadataPlanId: "sprint_monthly",
            metadataUsdAmountCents: 400,
            paidCurrency: "NGN",
            paidAmount: "5400.00",
            paymentMethod: "bank_transfer",
          },
        },
        {
          id: "e2",
          createdAt: "2026-12-13T00:05:00Z",
          payload: {
            reference: "topup_u2_xyz",
            metadataUserId: "u2",
            metadataKind: "topup",
            metadataUsdAmountCents: 500,
            paidCurrency: "NGN",
            paidAmount: "6643.89",
            paymentMethod: "card",
          },
        },
        {
          id: "e3",
          createdAt: "2026-12-13T00:01:00Z",
          payload: {
            reference: "pass_builder_monthly_u2_def",
            metadataUserId: "u2",
            metadataKind: "plan_pass",
            metadataPlanId: "builder_monthly",
            metadataUsdAmountCents: 1000,
            paidCurrency: "USD",
            paidAmount: "10.00",
            paymentMethod: "card",
          },
        },
      ],
      users,
    );

    expect(telemetry.totalPayments).toBe(3);
    expect(telemetry.totalUsdCents).toBe(1900);
    expect(telemetry.byCurrency[0]).toMatchObject({
      key: "NGN",
      count: 2,
      sharePct: 67,
      usdCents: 900,
    });
    expect(telemetry.byMethod[0]).toMatchObject({
      key: "card",
      label: "Card",
      count: 2,
    });
    expect(telemetry.byKind[0]).toMatchObject({
      key: "plan_pass",
      label: "One-time pass",
      count: 2,
    });
    expect(telemetry.recentPayments[0]?.username).toBe("ada");
  });
});
