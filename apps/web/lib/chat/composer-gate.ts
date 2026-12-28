import type {
  CreditGateStatus,
  FreeTierGateStatus,
} from "@/hooks/use-model-options";

export interface ComposerGate {
  reason: string | null;
  transient?: boolean;
}

export function resolveComposerGate(
  freeTierGate: FreeTierGateStatus | null,
  creditGate: CreditGateStatus | null,
  paidModelGate: ComposerGate | null,
): ComposerGate | null {
  if (freeTierGate) return { reason: freeTierGate.reason };
  if (creditGate?.blocked) {
    return creditGate.kind
      ? { reason: creditGate.reason }
      : { reason: "Usage check unavailable", transient: true };
  }
  return paidModelGate;
}

/** Keep context in the normal selector whenever it can still be opened. */
export function showHeaderContext({
  archived,
  archivedReview,
  gate,
}: {
  archived: boolean;
  archivedReview: boolean;
  gate: ComposerGate | null;
}) {
  return archived || archivedReview || (!!gate && !gate.transient);
}
