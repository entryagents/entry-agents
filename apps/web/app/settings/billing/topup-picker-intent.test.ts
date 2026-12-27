import { expect, test } from "bun:test";
import {
  BILLING_TOPUP_AMOUNTS_CENTS,
  readTopupPickerIntent,
} from "./topup-picker-intent";

test("accepts only the existing picker amounts without starting checkout", () => {
  for (const amount of BILLING_TOPUP_AMOUNTS_CENTS)
    expect(readTopupPickerIntent(new URLSearchParams(`topup=${amount}`))).toBe(
      amount,
    );
});
test("missing, unsupported, noncanonical and ambiguous intents remain closed", () => {
  for (const params of [
    "",
    "topup=",
    "topup=499",
    "topup=999",
    "topup=0500",
    "topup=500.0",
    "topup=5e2",
    "topup=-500",
    "topup=500&topup=1000",
    "topup=500&topup=500",
  ])
    expect(readTopupPickerIntent(new URLSearchParams(params))).toBeNull();
});
