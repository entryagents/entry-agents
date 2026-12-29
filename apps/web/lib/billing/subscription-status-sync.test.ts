import { expect, test } from "bun:test";
import { currentSubscriptionStatusPatch } from "./subscription-status-sync";

const current = {
  plan: "scale_monthly",
  billingSubscriptionCode: "sub-paid",
  billingCycleAnchor: new Date("2026-12-29T00:00:00Z"),
  currentPeriodEnd: new Date("2027-01-29T00:00:00Z"),
};
const matching = {
  current,
  subscriptionId: "sub-paid",
  periodStart: "2026-12-29T00:00:00Z",
  periodEnd: "2027-01-29T00:00:00Z",
  status: "active",
  cancelAtPeriodEnd: true,
};
test("an exact current paid subscription may update only status and cancel flag", () => {
  expect(currentSubscriptionStatusPatch(matching)).toEqual({
    subscriptionStatus: "active",
    cancelAtPeriodEnd: true,
  });
  expect(
    currentSubscriptionStatusPatch({ ...matching, status: "past_due" }),
  ).toEqual({ subscriptionStatus: "past_due", cancelAtPeriodEnd: true });
});
test("old subscription and one-time pass cannot be rebound", () => {
  expect(
    currentSubscriptionStatusPatch({ ...matching, subscriptionId: "sub-old" }),
  ).toBeNull();
  expect(
    currentSubscriptionStatusPatch({
      ...matching,
      current: { ...current, billingSubscriptionCode: null },
    }),
  ).toBeNull();
  expect(
    currentSubscriptionStatusPatch({
      ...matching,
      current: { ...current, plan: "free" },
    }),
  ).toBeNull();
});
test("same subscription code with prior, future, or malformed period cannot mutate the new pass", () => {
  for (const periodStart of [
    "2026-12-22T00:00:00Z",
    "2027-01-29T00:00:00Z",
    "malformed",
  ]) {
    expect(
      currentSubscriptionStatusPatch({ ...matching, periodStart }),
    ).toBeNull();
  }
  expect(
    currentSubscriptionStatusPatch({
      ...matching,
      periodEnd: "2027-02-28T00:00:00Z",
    }),
  ).toBeNull();
  expect(
    currentSubscriptionStatusPatch({
      ...matching,
      periodStart: null,
      periodEnd: null,
    }),
  ).toBeNull();
});
test("an end-only event can update an exact existing period, missing cancel does not uncancel", () => {
  expect(
    currentSubscriptionStatusPatch({
      ...matching,
      periodStart: null,
      cancelAtPeriodEnd: null,
    }),
  ).toEqual({ subscriptionStatus: "active" });
  expect(
    currentSubscriptionStatusPatch({
      ...matching,
      status: null,
      cancelAtPeriodEnd: null,
    }),
  ).toBeNull();
});
