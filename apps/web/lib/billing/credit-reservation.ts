/**
 * Atomic pre-flight credit reservation + post-step reconciliation.
 * Prevents concurrent chats from overdrawing a user's balance or 5h/weekly
 * pacing caps by reserving a conservative pre-flight amount before each step
 * and reconciling to exact `billed_cost_cents` after the step completes.
 */
export interface CreditReservation {
  reservationId: string;
  userId: string;
  reservedCents: number;
  createdAtMs: number;
}

const RESERVATION_TTL_MS = 5 * 60 * 1000; // 5m safety expiry
const activeReservations = new Map<string, CreditReservation>();

function pruneExpiredReservations(nowMs: number): void {
  for (const [id, r] of activeReservations) {
    if (nowMs - r.createdAtMs > RESERVATION_TTL_MS) {
      activeReservations.delete(id);
    }
  }
}

export function getActiveReservedCentsForUser(
  userId: string,
  nowMs: number = Date.now(),
): number {
  pruneExpiredReservations(nowMs);
  let total = 0;
  for (const r of activeReservations.values()) {
    if (r.userId === userId) {
      total += r.reservedCents;
    }
  }
  return total;
}

export function tryReserveCreditForStep(params: {
  reservationId: string;
  userId: string;
  reserveCents: number;
  availableBalanceCents: number;
  availableWindowBudgetCents: number | null;
  hasExtraCreditsBypass: boolean;
  nowMs?: number;
}): {
  ok: boolean;
  reason?: "insufficient_balance" | "window_cap_exceeded";
  reservedCents: number;
  totalReservedAfterCents: number;
} {
  const nowMs = params.nowMs ?? Date.now();
  pruneExpiredReservations(nowMs);
  const currentReserved = getActiveReservedCentsForUser(params.userId, nowMs);
  const reserve = Math.max(0, Math.round(params.reserveCents));

  if (currentReserved + reserve > params.availableBalanceCents) {
    return {
      ok: false,
      reason: "insufficient_balance",
      reservedCents: 0,
      totalReservedAfterCents: currentReserved,
    };
  }

  if (
    !params.hasExtraCreditsBypass &&
    params.availableWindowBudgetCents !== null &&
    currentReserved + reserve > params.availableWindowBudgetCents
  ) {
    return {
      ok: false,
      reason: "window_cap_exceeded",
      reservedCents: 0,
      totalReservedAfterCents: currentReserved,
    };
  }

  activeReservations.set(params.reservationId, {
    reservationId: params.reservationId,
    userId: params.userId,
    reservedCents: reserve,
    createdAtMs: nowMs,
  });

  return {
    ok: true,
    reservedCents: reserve,
    totalReservedAfterCents: currentReserved + reserve,
  };
}

export function releaseCreditReservation(reservationId: string): number {
  const existing = activeReservations.get(reservationId);
  if (!existing) return 0;
  activeReservations.delete(reservationId);
  return existing.reservedCents;
}
