import { describe, expect, test } from "bun:test";
import {
  decideAutoRouteStep,
  isComplexCodingPrompt,
  isDeepSeekPeakUtcHour,
} from "@entry-agents/agent";
import { virtualBashTool } from "../../../../packages/agent/tools/virtual-bash";
import { PURCHASED_CREDIT_TTL_DAYS } from "./credit-lot-policy";
import {
  getActiveReservedCentsForUser,
  releaseCreditReservation,
  tryReserveCreditForStep,
} from "./credit-reservation";
import {
  computeBilledCostCents,
  getActiveDealsSummaryForPlan,
  resolveModelDealRule,
} from "./model-deals";
import { ACTIVE_PLAN_IDS, PLAN_CATALOG } from "./plans";
import {
  getSandboxPlanPolicy,
  getWorkflowRunPlanLimits,
} from "./sandbox-limits";

describe("Plans, Model Deals, Auto-Route, Reservations & just-bash", () => {
  test("Weekly & Monthly plan catalog matches exact prices, base credits, and background run labels", () => {
    expect(ACTIVE_PLAN_IDS).toEqual([
      "free",
      "sprint_weekly",
      "sprint_monthly",
      "builder_weekly",
      "builder_monthly",
      "scale_weekly",
      "scale_monthly",
    ]);

    expect(PLAN_CATALOG.free.creditGrantCents).toBe(50);
    expect(PLAN_CATALOG.free.dailyPromptLimit).toBe(5);
    expect(PLAN_CATALOG.free.sandboxHoursCap).toBe(2);

    expect(PLAN_CATALOG.sprint_weekly.priceUsdCents).toBe(150);
    expect(PLAN_CATALOG.sprint_weekly.creditGrantCents).toBe(150);
    expect(PLAN_CATALOG.sprint_monthly.priceUsdCents).toBe(400);
    expect(PLAN_CATALOG.sprint_monthly.creditGrantCents).toBe(400);

    expect(PLAN_CATALOG.builder_weekly.priceUsdCents).toBe(350);
    expect(PLAN_CATALOG.builder_monthly.priceUsdCents).toBe(1000);
    expect(PLAN_CATALOG.builder_monthly.usageWindows?.weeklyLimitCents).toBe(
      250,
    );
    expect(PLAN_CATALOG.builder_monthly.usageWindows?.fiveHourLimitCents).toBe(
      200,
    );

    expect(PLAN_CATALOG.scale_weekly.priceUsdCents).toBe(800);
    expect(PLAN_CATALOG.scale_monthly.priceUsdCents).toBe(2500);
    expect(PLAN_CATALOG.scale_monthly.maxConcurrentVms).toBe(6);
    expect(PLAN_CATALOG.scale_monthly.snapshotRetentionDays).toBe(30);
    expect(PLAN_CATALOG.scale_monthly.usageWindows?.fiveHourLimitCents).toBe(
      875,
    );
    expect(PURCHASED_CREDIT_TTL_DAYS).toBeGreaterThanOrEqual(36_500);
  });

  test("Model Deals stretch_multiplier formula keeps :free at $0, stretches Flash, and passes frontier through at 1.0x", () => {
    const adminCfg = {
      updatedAt: new Date().toISOString(),
      autoRoute: {
        respectDeepSeekPeakUtc: true,
        peakStartUtcHour: 0,
        peakEndUtcHour: 16,
        offPeakFlashModelId: "deepseek-v4.1-flash",
        peakFlashModelId: "glm-5.3-flash",
        plannerModelId: "step-5-preview",
      },
      deals: [
        {
          modelId: "deepseek-v4.1-flash",
          label: "DeepSeek V4.1 Flash",
          category: "flash" as const,
          defaultRule: { enabled: true, stretchMultiplier: 1.5 },
          byPlan: {
            free: { enabled: true, stretchMultiplier: 1.5 },
            builder_monthly: { enabled: true, stretchMultiplier: 2.5 },
          },
        },
        {
          modelId: "glm-5.3-flash",
          label: "GLM 5.3 Flash",
          category: "flash" as const,
          defaultRule: { enabled: true, stretchMultiplier: 1.5 },
          byPlan: {
            scale_monthly: { enabled: true, stretchMultiplier: 3 },
          },
        },
      ],
    };

    const freeFlash = resolveModelDealRule(
      "deepseek-v4.1-flash",
      "free",
      adminCfg,
    );
    expect(freeFlash.stretchMultiplier).toBe(1.5);
    expect(computeBilledCostCents(15, freeFlash.stretchMultiplier)).toBe(10);

    const builderMonthlyFlash = resolveModelDealRule(
      "deepseek-v4.1-flash",
      "builder_monthly",
      adminCfg,
    );
    expect(builderMonthlyFlash.stretchMultiplier).toBe(2.5);
    expect(
      computeBilledCostCents(25, builderMonthlyFlash.stretchMultiplier),
    ).toBe(10);

    const scaleMonthlyFlash = resolveModelDealRule(
      "glm-5.3-flash",
      "scale_monthly",
      adminCfg,
    );
    expect(scaleMonthlyFlash.stretchMultiplier).toBe(3);
    expect(
      computeBilledCostCents(30, scaleMonthlyFlash.stretchMultiplier),
    ).toBe(10);

    const frontier = resolveModelDealRule(
      "kimi-k3",
      "builder_monthly",
      adminCfg,
    );
    expect(frontier.stretchMultiplier).toBe(1);
    expect(computeBilledCostCents(42, frontier.stretchMultiplier)).toBe(42);

    const freeModel = resolveModelDealRule(
      "mimo-v2.6-flash:free",
      "free",
      adminCfg,
    );
    expect(freeModel.stretchMultiplier).toBe(0);
    expect(computeBilledCostCents(99, freeModel.stretchMultiplier)).toBe(0);

    expect(
      getActiveDealsSummaryForPlan("builder_monthly", adminCfg).length,
    ).toBeGreaterThan(0);
  });

  test("Atomic pre-flight credit reservation prevents concurrent overdraw and supports Extra Credits pacing bypass", () => {
    const userId = "res-test-user";
    const r1 = tryReserveCreditForStep({
      reservationId: "r1",
      userId,
      reserveCents: 60,
      availableBalanceCents: 100,
      availableWindowBudgetCents: 80,
      hasExtraCreditsBypass: false,
    });
    expect(r1.ok).toBe(true);
    expect(getActiveReservedCentsForUser(userId)).toBe(60);

    // Concurrent second chat exceeds 80c window budget
    const r2Blocked = tryReserveCreditForStep({
      reservationId: "r2",
      userId,
      reserveCents: 30,
      availableBalanceCents: 100,
      availableWindowBudgetCents: 80,
      hasExtraCreditsBypass: false,
    });
    expect(r2Blocked.ok).toBe(false);
    expect(r2Blocked.reason).toBe("window_cap_exceeded");

    // With Extra Credits bypass, same reservation succeeds within balance
    const r2Bypass = tryReserveCreditForStep({
      reservationId: "r2",
      userId,
      reserveCents: 30,
      availableBalanceCents: 100,
      availableWindowBudgetCents: 80,
      hasExtraCreditsBypass: true,
    });
    expect(r2Bypass.ok).toBe(true);

    releaseCreditReservation("r1");
    releaseCreditReservation("r2");
    expect(getActiveReservedCentsForUser(userId)).toBe(0);
  });

  test("Smart Auto-Route routes Free/simple to Flash, paid step 0 to Planner, step 1+ to pinned Flash, and 1-step error recovery", () => {
    expect(isDeepSeekPeakUtcHour(10)).toBe(true);
    expect(isDeepSeekPeakUtcHour(20)).toBe(false);
    expect(isComplexCodingPrompt("hi")).toBe(false);
    expect(
      isComplexCodingPrompt("Implement a new billing API endpoint and tests"),
    ).toBe(true);

    const testConfig = {
      respectDeepSeekPeakUtc: true,
      peakStartUtcHour: 0,
      peakEndUtcHour: 16,
      offPeakFlashModelId: "deepseek-v4.1-flash",
      peakFlashModelId: "glm-5.3-flash",
      plannerModelId: "step-5-preview",
    };

    const freeDecision = decideAutoRouteStep({
      userPlan: "free",
      promptText: "Implement a full auth system",
      stepNumber: 0,
      consecutiveToolErrors: 0,
      nowUtcHour: 20,
      config: testConfig,
    });
    expect(freeDecision.role).toBe("flash");
    expect(freeDecision.modelId).toBe("deepseek-v4.1-flash");

    const peakFlash = decideAutoRouteStep({
      userPlan: "builder_monthly",
      promptText: "what is 2 + 2?",
      stepNumber: 0,
      consecutiveToolErrors: 0,
      nowUtcHour: 10,
      config: testConfig,
    });
    expect(peakFlash.modelId).toBe("glm-5.3-flash");

    const step0 = decideAutoRouteStep({
      userPlan: "builder_monthly",
      promptText: "Refactor the billing checkout workflow and add tests",
      stepNumber: 0,
      consecutiveToolErrors: 0,
      nowUtcHour: 20,
      config: testConfig,
    });
    expect(step0.role).toBe("planner");

    const step1 = decideAutoRouteStep({
      userPlan: "builder_monthly",
      promptText: "Refactor the billing checkout workflow and add tests",
      stepNumber: 1,
      consecutiveToolErrors: 0,
      nowUtcHour: 20,
      config: testConfig,
    });
    expect(step1.role).toBe("flash");

    const recovery = decideAutoRouteStep({
      userPlan: "builder_monthly",
      promptText: "Refactor the billing checkout workflow and add tests",
      stepNumber: 3,
      consecutiveToolErrors: 2,
      recoveryAlreadyUsed: false,
      nowUtcHour: 20,
      config: testConfig,
    });
    expect(recovery.role).toBe("planner-recovery");
    expect(recovery.triggersRecovery).toBe(true);

    const afterRecovery = decideAutoRouteStep({
      userPlan: "builder_monthly",
      promptText: "Refactor the billing checkout workflow and add tests",
      stepNumber: 4,
      consecutiveToolErrors: 2,
      recoveryAlreadyUsed: true,
      nowUtcHour: 20,
      config: testConfig,
    });
    expect(afterRecovery.role).toBe("flash");
  });

  test("Sandbox & background run limits reflect Free, Sprint, Builder, and Scale", () => {
    expect(getSandboxPlanPolicy("free").monthlyActiveHoursLimit).toBe(2);
    expect(getSandboxPlanPolicy("builder_monthly").maxConcurrentActiveVms).toBe(
      3,
    );
    expect(getSandboxPlanPolicy("scale_monthly").maxConcurrentActiveVms).toBe(
      6,
    );
    expect(getWorkflowRunPlanLimits("free").maxAutoContinuations).toBe(0);
    expect(
      getWorkflowRunPlanLimits("sprint_monthly").maxAutoContinuations,
    ).toBe(1);
    expect(
      getWorkflowRunPlanLimits("builder_monthly").maxAutoContinuations,
    ).toBe(3);
    expect(getWorkflowRunPlanLimits("scale_monthly").maxAutoContinuations).toBe(
      5,
    );
  });

  test("virtual_bash (just-bash) runs in-memory shell pipelines with zero VM boot", async () => {
    const res = (await virtualBashTool.execute!(
      {
        files: {
          "data.txt": "alpha\nbeta\nalpha\ngamma\n",
        },
        command: "sort data.txt | uniq -c | wc -l",
      },
      {
        toolCallId: "vbash-1",
        messages: [],
        abortSignal: new AbortController().signal,
      },
    )) as { success: boolean; stdout: string };

    expect(res.success).toBe(true);
    expect(res.stdout.trim()).toBe("3");
  });
});
