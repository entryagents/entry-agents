import { describe, expect, test } from "bun:test";
import { resolveUpgradeModalFromError } from "@/app/sessions/[sessionId]/chats/[chatId]/hooks/use-upgrade-limit-modal";
import {
  getSandboxPlanPolicy,
  resolveSandboxVcpusForPlan,
} from "./sandbox-limits";
import {
  canBootBoxdSandbox,
  evaluateSandboxMeteringSlice,
  evaluateTieredIdleDestroy,
  getDefaultSandboxPolicyConfig,
  getIncludedSandboxSecondsForPlan,
  getOverflowRateCentsPerHour,
  getSandboxVcpuWeight,
} from "./sandbox-metering";

describe("Sandbox metering, tiered auto-destroy, Heavy VM & upgrade modals", () => {
  test("Builder (3 VMs) and Scale (6 VMs) enforce tiered aggressive idle destroy and protect busy VMs", () => {
    const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0);

    // Builder: primary 180s, secondary #2 & #3 60s
    const builderPolicy = getSandboxPlanPolicy("builder_monthly");
    expect(builderPolicy.maxConcurrentActiveVms).toBe(3);
    expect(builderPolicy.autoDestroySeconds).toBe(180);
    expect(builderPolicy.secondaryAutoDestroySeconds).toBe(60);

    const builderEvals = evaluateTieredIdleDestroy({
      planId: "builder_monthly",
      nowMs,
      leases: [
        {
          handle: "vm-primary",
          sessionIds: ["s1"],
          lastActivityAtMs: nowMs - 100_000, // 100s idle (< 180s primary) -> stays warm
          isBusy: false,
        },
        {
          handle: "vm-secondary-idle",
          sessionIds: ["s2"],
          lastActivityAtMs: nowMs - 70_000, // 70s idle (>= 60s secondary) -> wait: more recent than vm-primary!
          isBusy: false,
        },
        {
          handle: "vm-secondary-busy",
          sessionIds: ["s3"],
          lastActivityAtMs: nowMs - 120_000, // 120s idle (>= 60s secondary) BUT busy -> protected!
          isBusy: true,
        },
      ],
    });

    // Sorted by most recently active first:
    // #0 = vm-secondary-idle (70s idle, primary threshold 180s -> stays warm)
    // #1 = vm-primary (100s idle, secondary threshold 60s -> destroy!)
    // #2 = vm-secondary-busy (120s idle, secondary threshold 60s, isBusy=true -> protected!)
    expect(builderEvals[0]).toMatchObject({
      handle: "vm-secondary-idle",
      tier: "primary",
      thresholdSeconds: 180,
      shouldDestroy: false,
    });
    expect(builderEvals[1]).toMatchObject({
      handle: "vm-primary",
      tier: "secondary",
      thresholdSeconds: 60,
      shouldDestroy: true,
    });
    expect(builderEvals[2]).toMatchObject({
      handle: "vm-secondary-busy",
      tier: "secondary",
      thresholdSeconds: 60,
      shouldDestroy: false,
    });

    // Scale: 6 VMs, primary 300s, secondary 90s
    const scalePolicy = getSandboxPlanPolicy("scale_monthly");
    expect(scalePolicy.maxConcurrentActiveVms).toBe(6);
    expect(scalePolicy.autoDestroySeconds).toBe(300);
    expect(scalePolicy.secondaryAutoDestroySeconds).toBe(90);

    const scaleEvals = evaluateTieredIdleDestroy({
      planId: "scale_monthly",
      nowMs,
      leases: [
        {
          handle: "scale-1",
          sessionIds: ["s1"],
          lastActivityAtMs: nowMs - 200_000, // 200s < 300s primary -> keep
          isBusy: false,
        },
        {
          handle: "scale-2",
          sessionIds: ["s2"],
          lastActivityAtMs: nowMs - 95_000, // wait: more recent -> becomes primary!
          isBusy: false,
        },
      ],
    });
    expect(scaleEvals[0].tier).toBe("primary");
    expect(scaleEvals[0].shouldDestroy).toBe(false);
    expect(scaleEvals[1].tier).toBe("secondary");
    expect(scaleEvals[1].thresholdSeconds).toBe(90);
    expect(scaleEvals[1].shouldDestroy).toBe(true);
  });

  test("2 vCPU / 4 GiB Heavy VM is strictly Scale-only (rejects client spoofing) and burns 2x weight ($0.24/hr overflow)", () => {
    expect(
      resolveSandboxVcpusForPlan({
        planId: "free",
        providerType: "boxd",
        sandboxTier: "heavy",
      }),
    ).toBe(1);
    expect(
      resolveSandboxVcpusForPlan({
        planId: "sprint_monthly",
        providerType: "boxd",
        sandboxTier: "heavy",
      }),
    ).toBe(1);
    expect(
      resolveSandboxVcpusForPlan({
        planId: "builder_monthly",
        providerType: "boxd",
        sandboxTier: "heavy",
      }),
    ).toBe(1);
    expect(
      resolveSandboxVcpusForPlan({
        planId: "scale_weekly",
        providerType: "boxd",
        sandboxTier: "standard",
      }),
    ).toBe(1);
    expect(
      resolveSandboxVcpusForPlan({
        planId: "scale_weekly",
        providerType: "boxd",
        sandboxTier: "heavy",
      }),
    ).toBe(2);
    expect(
      resolveSandboxVcpusForPlan({
        planId: "scale_monthly",
        providerType: "boxd",
        sandboxTier: "heavy",
      }),
    ).toBe(2);

    // 2x weight and $0.24/hr overflow rate
    expect(getSandboxVcpuWeight("standard")).toBe(1);
    expect(getSandboxVcpuWeight("heavy")).toBe(2);
    expect(getOverflowRateCentsPerHour("standard")).toBe(12);
    expect(getOverflowRateCentsPerHour("heavy")).toBe(24);

    // 25 wall-clock hours on 2 vCPU == 50 included 1-vCPU-equiv hours on Scale Monthly ($0 drain)
    const withinIncluded = evaluateSandboxMeteringSlice({
      planId: "scale_monthly",
      elapsedSeconds: 25 * 3600,
      priorWeightedSecondsInCycle: 0,
      sandboxTier: "heavy",
      planBalanceCents: 2500,
      extraCreditsCents: 0,
    });
    expect(withinIncluded.weightedSeconds).toBe(50 * 3600);
    expect(withinIncluded.overflowChargeCents).toBe(0);
    expect(withinIncluded.billingMode).toBe("included");

    // 1 extra wall-clock hour on 2 vCPU past 50h included => $0.24 (24 cents) overflow
    const heavyOverflow = evaluateSandboxMeteringSlice({
      planId: "scale_monthly",
      elapsedSeconds: 3600,
      priorWeightedSecondsInCycle: 60 * 3600,
      sandboxTier: "heavy",
      planBalanceCents: 1000,
      extraCreditsCents: 0,
    });
    expect(heavyOverflow.overflowChargeCents).toBe(24);
    expect(heavyOverflow.deductedFromPlanCents).toBe(24);
    expect(heavyOverflow.remainingPlanBalanceCents).toBe(976);
    expect(heavyOverflow.billingMode).toBe("overflow");
  });

  test("No separate sandbox bill: included $0 -> plan balance -> Extra Credits -> hard $0 stop", () => {
    const includedBuilder = getIncludedSandboxSecondsForPlan("builder_monthly");
    expect(includedBuilder).toBe(20 * 3600);

    // 1. Inside included hours => $0
    const s1 = evaluateSandboxMeteringSlice({
      planId: "builder_monthly",
      elapsedSeconds: 3600,
      priorWeightedSecondsInCycle: 10 * 3600,
      planBalanceCents: 500,
      extraCreditsCents: 500,
    });
    expect(s1.overflowChargeCents).toBe(0);
    expect(s1.billingMode).toBe("included");

    // 2. Crosses included hours: drains planBalanceCents first, then extraCreditsCents
    const s2 = evaluateSandboxMeteringSlice({
      planId: "builder_monthly",
      elapsedSeconds: 2 * 3600, // 2h @ $0.12/hr = 24 cents
      priorWeightedSecondsInCycle: 20 * 3600,
      planBalanceCents: 10,
      extraCreditsCents: 50,
    });
    expect(s2.overflowChargeCents).toBe(24);
    expect(s2.deductedFromPlanCents).toBe(10);
    expect(s2.deductedFromExtraCents).toBe(14);
    expect(s2.remainingPlanBalanceCents).toBe(0);
    expect(s2.remainingExtraCreditsCents).toBe(36);
    expect(s2.shouldStopAndBlockBoxd).toBe(false);
    expect(s2.billingMode).toBe("overflow");

    // 3. Exhausts wallet to $0 => clamped, never negative, triggers R2 snapshot + Boxd block
    const s3 = evaluateSandboxMeteringSlice({
      planId: "builder_monthly",
      elapsedSeconds: 5 * 3600, // 60 cents requested, only 36 cents left
      priorWeightedSecondsInCycle: 22 * 3600,
      planBalanceCents: 0,
      extraCreditsCents: 36,
    });
    expect(s3.overflowChargeCents).toBe(36);
    expect(s3.remainingPlanBalanceCents).toBe(0);
    expect(s3.remainingExtraCreditsCents).toBe(0);
    expect(s3.shouldStopAndBlockBoxd).toBe(true);
    expect(s3.billingMode).toBe("blocked");
    expect(s3.errorCode).toBe("SANDBOX_CAP_REACHED");

    // 4. Free tier has hard 2h cap with NO balance overflow
    const freeBootBlocked = canBootBoxdSandbox({
      planId: "free",
      cycleWeightedSeconds: 2 * 3600,
      planBalanceCents: 50,
      extraCreditsCents: 0,
    });
    expect(freeBootBlocked.allowed).toBe(false);
    if (!freeBootBlocked.allowed) {
      expect(freeBootBlocked.code).toBe("SANDBOX_CAP_REACHED");
    }

    // 5. Paid tier with $0 balance and exhausted included hours blocks Boxd boot
    const paidBootBlocked = canBootBoxdSandbox({
      planId: "sprint_weekly",
      cycleWeightedSeconds: 6 * 3600,
      planBalanceCents: 0,
      extraCreditsCents: 0,
    });
    expect(paidBootBlocked.allowed).toBe(false);
  });

  test("Handles negative, NaN, Infinity durations safely and never drops wallet below $0.00", () => {
    for (const badDuration of [
      -100,
      0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      const res = evaluateSandboxMeteringSlice({
        planId: "builder_monthly",
        elapsedSeconds: badDuration,
        priorWeightedSecondsInCycle: 25 * 3600,
        planBalanceCents: 100,
        extraCreditsCents: 100,
        config: getDefaultSandboxPolicyConfig(),
      });
      expect(res.overflowChargeCents).toBe(0);
      expect(res.remainingPlanBalanceCents).toBe(100);
      expect(res.remainingExtraCreditsCents).toBe(100);
    }
  });

  test("Maps all 5 structured limit error codes cleanly to UpgradeLimitModal reasons", () => {
    expect(
      resolveUpgradeModalFromError({
        planId: "free",
        errorCode: "FREE_DAILY_LIMIT_REACHED",
      }),
    ).toBe("free_daily_limit");

    expect(
      resolveUpgradeModalFromError({
        planId: "builder_monthly",
        errorCode: "SCALE_REQUIRED_FOR_HEAVY_VM",
      }),
    ).toBe("scale_heavy_vm");

    expect(
      resolveUpgradeModalFromError({
        planId: "sprint_weekly",
        errorCode: "SANDBOX_CAP_REACHED",
      }),
    ).toBe("sprint_weekly_or_vm_limit");

    expect(
      resolveUpgradeModalFromError({
        planId: "builder_monthly",
        errorCode: "PLAN_WINDOW_LIMIT_REACHED",
      }),
    ).toBe("builder_limit");

    expect(
      resolveUpgradeModalFromError({
        planId: "builder_monthly",
        errorCode: "PLAN_BALANCE_EXHAUSTED",
      }),
    ).toBe("builder_limit");

    expect(
      resolveUpgradeModalFromError({
        planId: "free",
        errorCode: "PLAN_BALANCE_EXHAUSTED",
      }),
    ).toBe("free_daily_limit");

    expect(
      resolveUpgradeModalFromError({
        planId: "builder_monthly",
        errorCode: "SANDBOX_CONCURRENCY_LIMIT_REACHED",
      }),
    ).toBe("builder_limit");

    expect(
      resolveUpgradeModalFromError({
        planId: "builder_monthly",
        errorMessage: "Unrelated network error",
      }),
    ).toBeNull();
  });

  test("4x16 Heavy VM burns 4x included vCPU-seconds and bills $0.48/hr in overflow", () => {
    const cfg = getDefaultSandboxPolicyConfig();
    // 1h on 4x16 while inside Scale Monthly 60 vCPU-hrs -> 4 vCPU-hrs consumed, $0 charged
    const included = evaluateSandboxMeteringSlice({
      planId: "scale_monthly",
      elapsedSeconds: 3600,
      priorWeightedSecondsInCycle: 0,
      sandboxSize: "4x16",
      planBalanceCents: 2500,
      extraCreditsCents: 0,
      config: cfg,
    });
    expect(included.weightedSeconds).toBe(4 * 3600);
    expect(included.overflowChargeCents).toBe(0);
    expect(included.billingMode).toBe("included");

    // 1h on 4x16 after 60 vCPU-hrs exhausted -> $0.48 (48 cents) overflow
    const overflow = evaluateSandboxMeteringSlice({
      planId: "scale_monthly",
      elapsedSeconds: 3600,
      priorWeightedSecondsInCycle: 60 * 3600,
      sandboxSize: "4x16",
      planBalanceCents: 2500,
      extraCreditsCents: 0,
      config: cfg,
    });
    expect(overflow.overflowChargeCents).toBe(48);
    expect(overflow.remainingPlanBalanceCents).toBe(2452);
    expect(overflow.billingMode).toBe("overflow");
  });

  test("Scale 8-vCPU eviction reclaims enough idle LRU 1x4 VMs to fit a 4x16 boot without evicting busy VMs", async () => {
    const { selectIdleSandboxesToEvict } = await import("./sandbox-limits");
    const now = Date.now();
    // 6 existing 1x4 VMs (6 vCPUs total). Booting a 4x16 (+4 vCPUs = 10 > 8)
    // must evict 2 oldest idle VMs (6 - 2 + 4 = 8 vCPUs, 6 - 2 + 1 = 5 <= 6 VMs).
    const sessions = [1, 2, 3, 4, 5, 6].map((i) => ({
      id: `s-${i}`,
      status: "active",
      sandboxState: {
        type: "boxd" as const,
        machineId: `vm-${i}`,
        machineName: `entry-${i}`,
      },
      lastActivityAt: new Date(now - (10 - i) * 60_000),
      vcpus: 1,
    }));

    const evicted = selectIdleSandboxesToEvict({
      currentSessionId: "s-new",
      requestedProviderType: "boxd",
      maxConcurrentActiveVms: 6,
      maxConcurrentVcpus: 8,
      requestedVcpus: 4,
      userSessions: sessions,
      busySessionIds: new Set(["s-1"]), // oldest s-1 is busy -> must NOT be evicted!
    });

    expect(evicted.map((e) => e.handle)).toEqual(["boxd:vm-2", "boxd:vm-3"]);
  });
});
