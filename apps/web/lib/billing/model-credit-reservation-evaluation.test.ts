/* eslint-disable unicorn/prefer-bigint-literals -- The web tsconfig targets ES2017; BigInt literals fail TS2737. */
import { expect, test } from "bun:test";
import { evaluateSharedBalanceCapacity } from "./model-credit-reservation-evaluation";

test("the last cent cannot fund two coordinated effects; unknown bound and uncoordinated ledger cannot prove capacity", () => {
  const initial = {
    balanceCents: BigInt(1),
    accruedMicros: BigInt(0),
    outstandingMicros: BigInt(0),
    maximumMicros: BigInt(10_000),
    allProducersCoordinated: true,
  };
  expect(evaluateSharedBalanceCapacity(initial)).toEqual({
    outcome: "available",
    remainingMicros: BigInt(0),
  });
  expect(
    evaluateSharedBalanceCapacity({
      ...initial,
      outstandingMicros: BigInt(10_000),
    }),
  ).toEqual({ outcome: "insufficient" });
  expect(
    evaluateSharedBalanceCapacity({
      ...initial,
      allProducersCoordinated: false,
    }),
  ).toEqual({ outcome: "uncoordinated" });
  expect(
    evaluateSharedBalanceCapacity({ ...initial, maximumMicros: null }),
  ).toEqual({ outcome: "unknown_bound" });
  expect(
    evaluateSharedBalanceCapacity({ ...initial, maximumMicros: BigInt(0) }),
  ).toEqual({ outcome: "invalid" });
  expect(
    evaluateSharedBalanceCapacity({ ...initial, maximumMicros: -BigInt(1) }),
  ).toEqual({ outcome: "invalid" });
  expect(
    evaluateSharedBalanceCapacity({ ...initial, accruedMicros: -BigInt(1) }),
  ).toEqual({ outcome: "invalid" });
  expect(
    evaluateSharedBalanceCapacity({
      ...initial,
      accruedMicros: BigInt(10_000),
    }),
  ).toEqual({ outcome: "invalid" });
  expect(
    evaluateSharedBalanceCapacity({
      ...initial,
      outstandingMicros: -BigInt(1),
    }),
  ).toEqual({ outcome: "invalid" });
  expect(
    evaluateSharedBalanceCapacity({ ...initial, balanceCents: -BigInt(1) }),
  ).toEqual({ outcome: "insufficient" });
});

test("known bounded settlement preserves shared microscopic capacity for every tested balance, carry, outstanding and cost; unknown holds stay reserved", () => {
  let checked = 0;
  for (const balanceCents of [
    BigInt(0),
    BigInt(1),
    BigInt(2),
    BigInt(10),
    BigInt(100),
    BigInt(2_147_483_647),
  ])
    for (const accruedMicros of [
      BigInt(0),
      BigInt(1),
      BigInt(3333),
      BigInt(9999),
    ])
      for (const outstandingMicros of [
        BigInt(0),
        BigInt(1),
        BigInt(1000),
        BigInt(9999),
        BigInt(10000),
        BigInt(25000),
      ])
        for (const maximumMicros of [
          BigInt(1),
          BigInt(10),
          BigInt(999),
          BigInt(9999),
          BigInt(10000),
          BigInt(25000),
        ]) {
          const input = {
            balanceCents,
            accruedMicros,
            outstandingMicros,
            maximumMicros,
            allProducersCoordinated: true,
          };
          const available = evaluateSharedBalanceCapacity(input);
          const margin =
            balanceCents * BigInt(10000) -
            accruedMicros -
            outstandingMicros -
            maximumMicros;
          if (margin < BigInt(0)) {
            expect(available).toEqual({ outcome: "insufficient" });
            checked++;
            continue;
          }
          expect(available).toEqual({
            outcome: "available",
            remainingMicros: margin,
          });
          // Unknown provider outcome: retain the reservation. No free capacity
          // appears merely because time passed or there was no returned usage.
          expect(
            evaluateSharedBalanceCapacity({
              ...input,
              outstandingMicros: outstandingMicros + maximumMicros,
              maximumMicros: BigInt(1),
            }),
          ).toEqual(
            margin > BigInt(0)
              ? { outcome: "available", remainingMicros: margin - BigInt(1) }
              : { outcome: "insufficient" },
          );
          for (const actualMicros of [
            BigInt(0),
            maximumMicros / BigInt(2),
            maximumMicros,
          ]) {
            // The actual ledger carries sub-cent debt; settlement consumes the
            // bound once, releases unused exposure, and cannot create a negative
            // remaining funded margin when actual<=bound. This is arithmetic,
            // not proof of exactly-once DB settlement or a provider's cost bound.
            const charged = (accruedMicros + actualMicros) / BigInt(10000);
            const carry = (accruedMicros + actualMicros) % BigInt(10000);
            const after =
              (balanceCents - charged) * BigInt(10000) -
              carry -
              outstandingMicros;
            expect(after).toBe(margin + maximumMicros - actualMicros);
            expect(after >= BigInt(0)).toBe(true);
          }
          checked++;
        }
  expect(checked).toBe(864);
});
