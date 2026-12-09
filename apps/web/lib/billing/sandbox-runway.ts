import {
  BOXD_SIZE_IDS,
  BOXD_SIZE_SPECS,
  type BoxdSizeId,
  type BoxdSizeSpec,
} from "@entry-agents/sandbox";

export { BOXD_SIZE_IDS, BOXD_SIZE_SPECS, type BoxdSizeId, type BoxdSizeSpec };

export interface SandboxRunwayPerSize {
  size: BoxdSizeId;
  vcpu: 1 | 2 | 4;
  ramGib: 4 | 8 | 16;
  weight: 1 | 2 | 4;
  overflowCentsPerHour: number;
  includedWallSeconds: number;
  overflowWallSeconds: number;
  totalWallSeconds: number;
  includedLabel: string;
  overflowLabel: string;
  totalLabel: string;
}

export interface ComputeSandboxRunwayInput {
  includedWeightedSecondsTotal: number;
  usedWeightedSeconds: number;
  walletBalanceCents: number;
  allowOverflow: boolean;
  activeTotalVcpus?: number;
  /** Optional custom overflow rate overrides in USD cents/hour per size. */
  overflowRatesCentsPerHour?: Partial<Record<BoxdSizeId, number>>;
}

export interface SandboxRunwaySnapshot {
  includedWeightedSecondsTotal: number;
  usedWeightedSeconds: number;
  remainingWeightedSeconds: number;
  usedPercent: number;
  inOverflow: boolean;
  walletBalanceCents: number;
  allowOverflow: boolean;
  /** Live aggregate wall-clock seconds remaining across all active vCPUs (when activeTotalVcpus > 0). */
  activeMultiVmIncludedWallSeconds: number | null;
  activeMultiVmIncludedLabel: string | null;
  bySize: Record<BoxdSizeId, SandboxRunwayPerSize>;
}

function sanitizeNonNegativeInt(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

/**
 * Formats integer wall-clock seconds into compact, tabular-friendly labels:
 * - >= 3600s with 0 remainder mins -> "60h"
 * - >= 3600s with mins -> "1h 30m"
 * - < 3600s -> "45m" or "0m"
 */
export function formatRunwayDuration(seconds: number): string {
  const safeSeconds = sanitizeNonNegativeInt(seconds);
  if (safeSeconds <= 0) {
    return "0m";
  }
  const totalMinutes = Math.floor(safeSeconds / 60);
  if (totalMinutes <= 0) {
    return "<1m";
  }
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours === 0) {
    return `${mins}m`;
  }
  if (mins === 0) {
    return `${hours}h`;
  }
  return `${hours}h ${mins}m`;
}

/**
 * Pure, zero-NaN, integer-floor runway calculator shared across APIs,
 * the 60s sandbox reaper, and workspace/billing UI.
 */
export function computeSandboxRunway(
  input: ComputeSandboxRunwayInput,
): SandboxRunwaySnapshot {
  const total = sanitizeNonNegativeInt(input.includedWeightedSecondsTotal);
  const used = sanitizeNonNegativeInt(input.usedWeightedSeconds);
  const walletCents = sanitizeNonNegativeInt(input.walletBalanceCents);
  const allowOverflow = Boolean(input.allowOverflow);
  const activeTotalVcpus = sanitizeNonNegativeInt(input.activeTotalVcpus);

  const remainingWeightedSeconds = Math.max(0, total - used);
  const usedPercent =
    total > 0 ? Math.min(100, Math.floor((used * 100) / total)) : 100;
  const inOverflow =
    remainingWeightedSeconds === 0 && total >= 0 && used >= total;

  const buildSizeEntry = (size: BoxdSizeId): SandboxRunwayPerSize => {
    const spec = BOXD_SIZE_SPECS[size];
    const overrideRate = input.overflowRatesCentsPerHour?.[size];
    const rateCentsPerHour =
      typeof overrideRate === "number" &&
      Number.isFinite(overrideRate) &&
      overrideRate > 0
        ? Math.floor(overrideRate)
        : spec.overflowCentsPerHour;

    const includedWallSeconds = Math.floor(
      remainingWeightedSeconds / spec.weight,
    );
    const overflowWallSeconds =
      allowOverflow && walletCents > 0 && rateCentsPerHour > 0
        ? Math.floor((walletCents * 3600) / rateCentsPerHour)
        : 0;
    const totalWallSeconds = includedWallSeconds + overflowWallSeconds;

    return {
      size,
      vcpu: spec.vcpu,
      ramGib: spec.ramGib,
      weight: spec.weight,
      overflowCentsPerHour: rateCentsPerHour,
      includedWallSeconds,
      overflowWallSeconds,
      totalWallSeconds,
      includedLabel: formatRunwayDuration(includedWallSeconds),
      overflowLabel: formatRunwayDuration(overflowWallSeconds),
      totalLabel: formatRunwayDuration(totalWallSeconds),
    };
  };

  const activeMultiVmIncludedWallSeconds =
    activeTotalVcpus > 0
      ? Math.floor(remainingWeightedSeconds / activeTotalVcpus)
      : null;

  return {
    includedWeightedSecondsTotal: total,
    usedWeightedSeconds: used,
    remainingWeightedSeconds,
    usedPercent,
    inOverflow,
    walletBalanceCents: walletCents,
    allowOverflow,
    activeMultiVmIncludedWallSeconds,
    activeMultiVmIncludedLabel:
      activeMultiVmIncludedWallSeconds !== null
        ? formatRunwayDuration(activeMultiVmIncludedWallSeconds)
        : null,
    bySize: {
      "1x4": buildSizeEntry("1x4"),
      "2x8": buildSizeEntry("2x8"),
      "4x16": buildSizeEntry("4x16"),
    },
  };
}
