import { describe, expect, test } from "bun:test";
import { computeSandboxRunway, formatRunwayDuration } from "./sandbox-runway";

describe("formatRunwayDuration", () => {
  test("formats hours, minutes, zero, and malformed inputs cleanly", () => {
    expect(formatRunwayDuration(60 * 3600)).toBe("60h");
    expect(formatRunwayDuration(90 * 60)).toBe("1h 30m");
    expect(formatRunwayDuration(45 * 60)).toBe("45m");
    expect(formatRunwayDuration(22 * 60)).toBe("22m");
    expect(formatRunwayDuration(0)).toBe("0m");
    expect(formatRunwayDuration(-500)).toBe("0m");
    expect(formatRunwayDuration(Number.NaN)).toBe("0m");
    expect(formatRunwayDuration(Number.POSITIVE_INFINITY)).toBe("0m");
  });
});

describe("computeSandboxRunway", () => {
  test("computes fresh Scale monthly 60 vCPU-hrs cleanly (60h / 30h / 15h)", () => {
    const r = computeSandboxRunway({
      includedWeightedSecondsTotal: 60 * 3600,
      usedWeightedSeconds: 0,
      walletBalanceCents: 2500,
      allowOverflow: true,
    });

    expect(r.remainingWeightedSeconds).toBe(216_000);
    expect(r.usedPercent).toBe(0);
    expect(r.inOverflow).toBe(false);
    expect(r.bySize["1x4"].includedLabel).toBe("60h");
    expect(r.bySize["2x8"].includedLabel).toBe("30h");
    expect(r.bySize["4x16"].includedLabel).toBe("15h");
  });

  test("computes mid-month runway (36h / 18h / 9h) and low runway (1h 30m / 45m / 22m)", () => {
    const mid = computeSandboxRunway({
      includedWeightedSecondsTotal: 60 * 3600,
      usedWeightedSeconds: 24 * 3600,
      walletBalanceCents: 1000,
      allowOverflow: true,
    });
    expect(mid.usedPercent).toBe(40);
    expect(mid.bySize["1x4"].includedLabel).toBe("36h");
    expect(mid.bySize["2x8"].includedLabel).toBe("18h");
    expect(mid.bySize["4x16"].includedLabel).toBe("9h");

    const low = computeSandboxRunway({
      includedWeightedSecondsTotal: 60 * 3600,
      usedWeightedSeconds: 60 * 3600 - 5400, // 90 vCPU-min left
      walletBalanceCents: 0,
      allowOverflow: true,
    });
    expect(low.bySize["1x4"].includedLabel).toBe("1h 30m");
    expect(low.bySize["2x8"].includedLabel).toBe("45m");
    expect(low.bySize["4x16"].includedLabel).toBe("22m");
  });

  test("computes exhausted included hours + exact overflow wall time at $0.12/$0.24/$0.48 per hr", () => {
    const exhausted = computeSandboxRunway({
      includedWeightedSecondsTotal: 60 * 3600,
      usedWeightedSeconds: 60 * 3600,
      walletBalanceCents: 240, // $2.40 -> 20h@1x4, 10h@2x8, 5h@4x16
      allowOverflow: true,
      activeTotalVcpus: 4,
    });

    expect(exhausted.inOverflow).toBe(true);
    expect(exhausted.bySize["1x4"].includedLabel).toBe("0m");
    expect(exhausted.bySize["1x4"].overflowLabel).toBe("20h");
    expect(exhausted.bySize["2x8"].overflowLabel).toBe("10h");
    expect(exhausted.bySize["4x16"].overflowLabel).toBe("5h");
    expect(exhausted.activeMultiVmIncludedLabel).toBe("0m");
  });

  test("sanitizes NaN, negative, and Infinity inputs without throwing or producing NaN", () => {
    const weird = computeSandboxRunway({
      includedWeightedSecondsTotal: Number.NaN,
      usedWeightedSeconds: -100,
      walletBalanceCents: Number.POSITIVE_INFINITY,
      allowOverflow: true,
      activeTotalVcpus: -4,
    });

    expect(weird.remainingWeightedSeconds).toBe(0);
    expect(weird.bySize["1x4"].totalWallSeconds).toBe(0);
    expect(weird.bySize["4x16"].includedLabel).toBe("0m");
    expect(weird.activeMultiVmIncludedWallSeconds).toBeNull();
  });
});
