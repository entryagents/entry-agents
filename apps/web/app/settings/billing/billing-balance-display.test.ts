import { expect, test } from "bun:test";
import {
  hasMatchingCreditBreakdown,
  outstandingCreditCents,
} from "./billing-balance-display";

const receipt = {
  creditBalanceCents: 800,
  planCreditCents: 600,
  freeCreditCents: 0,
  giftedCreditCents: 0,
  topUpBalanceCents: 200,
};
test("matching active lots and available balance", () => {
  expect(hasMatchingCreditBreakdown(receipt)).toBe(true);
  expect(
    hasMatchingCreditBreakdown({
      ...receipt,
      creditBalanceCents: -1,
      planCreditCents: 0,
      topUpBalanceCents: 0,
    }),
  ).toBe(true);
});
test("mixed epoch, absent or malformed breakdown cannot become verified available credit", () => {
  expect(
    hasMatchingCreditBreakdown({ ...receipt, creditBalanceCents: 200 }),
  ).toBe(false);
  expect(
    hasMatchingCreditBreakdown({ ...receipt, topUpBalanceCents: undefined }),
  ).toBe(false);
  expect(
    hasMatchingCreditBreakdown({ ...receipt, giftedCreditCents: -1 }),
  ).toBe(false);
  expect(
    hasMatchingCreditBreakdown({ ...receipt, creditBalanceCents: NaN }),
  ).toBe(false);
  expect(
    hasMatchingCreditBreakdown({ ...receipt, creditBalanceCents: 0.5 }),
  ).toBe(false);
});

test("negative recorded balance shows outstanding usage separately from available credit", () => {
  expect(outstandingCreditCents(-170)).toBe(170);
  expect(outstandingCreditCents(0)).toBe(0);
  expect(outstandingCreditCents(200)).toBe(0);
  expect(outstandingCreditCents(Number.NaN)).toBe(0);
});
