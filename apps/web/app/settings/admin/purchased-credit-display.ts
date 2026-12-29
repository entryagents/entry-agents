import { expiryForNewLot } from "@/lib/billing/credit-lot-policy";

/** Recognize the policy's 100-year internal sentinel without concealing
 * atypical short dated imported lots. Allow DB/app creation-clock skew. */
export function isPurchasedExpirySentinel(lot: {
  kind: string;
  createdAt: string;
  expiresAt: string;
}): boolean {
  if (lot.kind !== "purchased") return false;
  const created = new Date(lot.createdAt);
  const expires = Date.parse(lot.expiresAt);
  if (!Number.isFinite(created.getTime()) || !Number.isFinite(expires)) {
    return false;
  }
  const sentinel = expiryForNewLot("purchased", created).getTime();
  return Math.abs(expires - sentinel) <= 24 * 60 * 60 * 1000;
}
