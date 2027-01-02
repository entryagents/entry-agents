import { expect, test } from "bun:test";
import {
  sidebarBillingDelay,
  sidebarBillingFreshness,
} from "./sidebar-billing-clock";

const end = Date.parse("2027-01-02T00:00:00.000Z");
const expiresAt = new Date(end).toISOString();

test("positive Free and gifted lots invalidate balance at their own boundaries", () => {
  const receipt = {
    plan: "free",
    freeCreditCents: 25,
    freeExpiresAt: expiresAt,
    giftedCreditCents: 50,
    giftedExpiresAt: new Date(end + 1000).toISOString(),
  };
  expect(sidebarBillingFreshness(receipt, end - 1)).toEqual({
    balanceCurrent: true,
    planCurrent: true,
    nextChangeAt: end,
  });
  expect(sidebarBillingFreshness(receipt, end)).toEqual({
    balanceCurrent: false,
    planCurrent: true,
    nextChangeAt: end + 1000,
  });
  expect(
    sidebarBillingFreshness({ ...receipt, freeCreditCents: 0 }, end),
  ).toEqual({
    balanceCurrent: true,
    planCurrent: true,
    nextChangeAt: end + 1000,
  });
  expect(
    sidebarBillingFreshness({ ...receipt, freeCreditCents: 0 }, end + 1000)
      .balanceCurrent,
  ).toBe(false);
});

test("admin access is independent of the actual plan lot expiry", () => {
  const receipt = {
    plan: "builder_monthly",
    isAdmin: true,
    planCreditCents: 600,
    planExpiresAt: expiresAt,
    expiresAt: new Date(end + 1000).toISOString(),
  };
  expect(sidebarBillingFreshness(receipt, end - 1).balanceCurrent).toBe(true);
  expect(sidebarBillingFreshness(receipt, end)).toEqual({
    balanceCurrent: false,
    planCurrent: true,
    nextChangeAt: null,
  });
  expect(
    sidebarBillingFreshness(
      { ...receipt, planCreditCents: 0, planExpiresAt: null },
      end + 1000,
    ),
  ).toEqual({
    balanceCurrent: true,
    planCurrent: true,
    nextChangeAt: null,
  });
});

test("non-admin paid entitlement ends strictly after its exact pass end", () => {
  const receipt = { plan: "builder_monthly", expiresAt, planCreditCents: 0 };
  expect(sidebarBillingFreshness(receipt, end)).toEqual({
    balanceCurrent: true,
    planCurrent: true,
    nextChangeAt: end + 1,
  });
  expect(sidebarBillingFreshness(receipt, end + 1)).toEqual({
    balanceCurrent: false,
    planCurrent: false,
    nextChangeAt: null,
  });
});

test("positive lots with missing or invalid actual expiry cannot verify credit", () => {
  const paid = {
    plan: "builder_monthly",
    isAdmin: true,
    planCreditCents: 1,
    expiresAt: new Date(end + 1000).toISOString(),
  };
  for (const planExpiresAt of [
    undefined,
    null,
    "",
    "invalid",
    "2027-02-30T00:00:00.000Z",
    "2027",
  ]) {
    expect(sidebarBillingFreshness({ ...paid, planExpiresAt }, end)).toEqual({
      balanceCurrent: false,
      planCurrent: true,
      nextChangeAt: null,
    });
  }
  expect(
    sidebarBillingFreshness({ ...paid, planCreditCents: 0 }, end)
      .balanceCurrent,
  ).toBe(true);
  expect(
    sidebarBillingFreshness({ plan: "free", freeCreditCents: 1 }, end)
      .balanceCurrent,
  ).toBe(false);
  expect(
    sidebarBillingFreshness(
      { plan: "free", giftedCreditCents: 1, giftedExpiresAt: "invalid" },
      end,
    ).balanceCurrent,
  ).toBe(false);
  expect(
    sidebarBillingFreshness({ plan: "free", freeCreditCents: 0 }, end),
  ).toEqual({ balanceCurrent: true, planCurrent: true, nextChangeAt: null });
  expect(sidebarBillingFreshness(undefined, end).balanceCurrent).toBe(false);
});

test("timer schedules exact boundaries, including delayed effects and long-lived tabs", () => {
  expect(sidebarBillingDelay(end, end - 5)).toBe(5);
  expect(sidebarBillingDelay(end, end)).toBe(1);
  expect(sidebarBillingDelay(end, end + 2)).toBe(1);
  expect(sidebarBillingDelay(end + 200000000, end)).toBe(86400000);
  expect(sidebarBillingDelay(null, end)).toBeNull();
});
