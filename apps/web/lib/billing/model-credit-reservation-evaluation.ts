/* eslint-disable unicorn/prefer-bigint-literals -- The web tsconfig targets ES2017; BigInt literals fail TS2737. */
/**
 * Offline arithmetic contract for a future shared reservation ledger.
 * Not an admission policy and not called by runtime. Assumes the *same*
 * account lock fences expiry, reservations, and every spend producer;
 * the provider maximum is a verified upper bound in billed USD micros.
 * No such complete production coordination is currently established.
 */
export function evaluateSharedBalanceCapacity(input: {
  balanceCents: bigint;
  accruedMicros: bigint;
  outstandingMicros: bigint;
  maximumMicros: bigint | null;
  allProducersCoordinated: boolean;
}):
  | { outcome: "available"; remainingMicros: bigint }
  | {
      outcome: "invalid" | "uncoordinated" | "unknown_bound" | "insufficient";
    } {
  if (!input.allProducersCoordinated) return { outcome: "uncoordinated" };
  if (input.maximumMicros === null) return { outcome: "unknown_bound" };
  if (
    input.accruedMicros < BigInt(0) ||
    input.accruedMicros >= BigInt(10_000) ||
    input.outstandingMicros < BigInt(0) ||
    input.maximumMicros <= BigInt(0)
  )
    return { outcome: "invalid" };
  const remainingMicros =
    input.balanceCents * BigInt(10_000) -
    input.accruedMicros -
    input.outstandingMicros -
    input.maximumMicros;
  if (remainingMicros < BigInt(0)) return { outcome: "insufficient" };
  return { outcome: "available", remainingMicros };
}
