import { expect, test } from "bun:test";
import {
  shouldApplyPlanWindows,
  shouldMonitorPlanLimits,
  getBillingMonitorStopReason,
  classifyProviderAbort,
  canRetryInterruptedStep,
} from "./background-runtime-policy";
test("verified admin exempt from plan windows and monitor cannot downgrade admin", () => {
  expect(shouldApplyPlanWindows(true)).toBe(false);
  expect(shouldMonitorPlanLimits(false)).toBe(false);
  expect(
    getBillingMonitorStopReason({
      enforceCreditBlock: false,
      creditBalanceCents: 0,
      freeGateEnabled: false,
      exceededWindow: true,
      purchasedCreditCents: 0,
    }),
  ).toBeNull();
});
test("non-admin balance/window limits are respected but extras bypass pacing", () => {
  expect(
    getBillingMonitorStopReason({
      enforceCreditBlock: true,
      creditBalanceCents: 0,
    }),
  ).toBe("credit");
  expect(
    getBillingMonitorStopReason({
      enforceCreditBlock: true,
      creditBalanceCents: 5,
      exceededWindow: true,
      purchasedCreditCents: 0,
    }),
  ).toBe("window");
  expect(
    getBillingMonitorStopReason({
      enforceCreditBlock: true,
      creditBalanceCents: 5,
      exceededWindow: true,
      purchasedCreditCents: 10,
    }),
  ).toBeNull();
  expect(
    getBillingMonitorStopReason({
      enforceCreditBlock: true,
      exceededWindow: true,
    }),
  ).toBeNull();
  expect(
    getBillingMonitorStopReason({
      enforceCreditBlock: true,
      freeGateEnabled: false,
    }),
  ).toBe("free_gate");
});
test("an upstream AbortError without real cancellation is a provider interruption, not a user stop", () => {
  expect(
    classifyProviderAbort({
      controllerAborted: false,
      errorAbortLike: true,
      verifiedCancelled: false,
    }),
  ).toBe("provider_interruption");
  expect(
    classifyProviderAbort({
      controllerAborted: true,
      errorAbortLike: true,
      verifiedCancelled: false,
    }),
  ).toBe("stop");
  expect(
    classifyProviderAbort({
      controllerAborted: false,
      errorAbortLike: true,
      verifiedCancelled: true,
    }),
  ).toBe("stop");
});

test("reasoning-only no-output steps can recover, but visible text or tool start blocks replay", () => {
  expect(
    canRetryInterruptedStep({ visibleText: false, toolStarted: false }),
  ).toBe(true);
  expect(
    canRetryInterruptedStep({ visibleText: true, toolStarted: false }),
  ).toBe(false);
  expect(
    canRetryInterruptedStep({ visibleText: false, toolStarted: true }),
  ).toBe(false);
});
