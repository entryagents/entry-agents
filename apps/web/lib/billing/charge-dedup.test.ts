import { describe, expect, test } from "bun:test";
import {
  buildChargeEventKeys,
  isConfirmedPaidCheckout,
  pickChargeReference,
} from "./charge-dedup";

describe("one-time payment identity", () => {
  test("merchant reference + trusted checkout aliases overlap fallback delivery under either arrival order", () => {
    for (const kind of ["topup", "plan_pass"]) {
      const checkoutId = "chk_123";
      const reference = `${kind}_user_123`;
      const callbackKeys = buildChargeEventKeys({
        reference,
        checkoutId,
        metadataKind: kind,
      });
      const webhookFallbackKeys = buildChargeEventKeys({
        reference: checkoutId,
        checkoutId,
        metadataKind: kind,
      });
      expect(callbackKeys).toEqual([
        `collection.succeeded:${reference}`,
        "collection.succeeded:chk_123",
      ]);
      expect(webhookFallbackKeys).toEqual(["collection.succeeded:chk_123"]);
      for (const deliveries of [
        [callbackKeys, webhookFallbackKeys],
        [webhookFallbackKeys, callbackKeys],
      ]) {
        const claimed = new Set<string>();
        let grants = 0;
        for (const keys of deliveries) {
          if (!keys.some((key) => claimed.has(key))) grants++;
          for (const key of keys) claimed.add(key);
        }
        expect(grants).toBe(1);
      }
    }
  });
  test("legacy renewals do not collapse distinct invoice references sharing a checkout", () => {
    for (const reference of ["invoice-1", "invoice-2"]) {
      expect(
        buildChargeEventKeys({
          reference,
          checkoutId: "same-original-checkout",
          metadataKind: "subscription",
        }),
      ).toEqual([`collection.succeeded:${reference}`]);
    }
  });
  test("missing one-time identity never falls back to unrelated event or invoice ID", () => {
    expect(
      pickChargeReference({
        eventId: "evt1",
        chargeId: "ch1",
        invoiceId: "invoice1",
        metadataKind: "topup",
      }),
    ).toBeNull();
    expect(
      pickChargeReference({ checkoutId: "chk1", metadataKind: "topup" }),
    ).toBe("chk1");
    expect(
      pickChargeReference({
        reference: "merchant",
        checkoutId: "chk1",
        metadataKind: "plan_pass",
      }),
    ).toBe("merchant");
    expect(
      pickChargeReference({
        invoiceId: "invoice1",
        metadataKind: "subscription",
      }),
    ).toBe("invoice1");
  });
  test("only confirmed paid terminal checkout without contradictory charge qualifies", () => {
    expect(
      isConfirmedPaidCheckout({
        status: "completed",
        paymentStatus: "paid",
        chargeStatus: "succeeded",
      }),
    ).toBe(true);
    expect(
      isConfirmedPaidCheckout({
        status: "completed",
        paymentStatus: "paid",
        chargeStatus: null,
      }),
    ).toBe(true);
    for (const chargeStatus of [
      "failed",
      "underpaid",
      "accepted",
      "refunded",
    ]) {
      expect(
        isConfirmedPaidCheckout({
          status: "completed",
          paymentStatus: "paid",
          chargeStatus,
        }),
      ).toBe(false);
    }
    expect(
      isConfirmedPaidCheckout({ status: "open", paymentStatus: "paid" }),
    ).toBe(false);
    expect(
      isConfirmedPaidCheckout({ status: "completed", paymentStatus: null }),
    ).toBe(false);
  });
});
