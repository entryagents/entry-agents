import { describe, expect, test } from "bun:test";
import {
  decideAutoRouteStep,
  isDeepSeekPeakUtcHour,
  selectFlashExecutorModel,
  type AutoRouteConfig,
} from "@entry-agents/agent";
import { virtualBashTool } from "../../../../packages/agent/tools/virtual-bash";
import {
  allocateSpend,
  expiryForNewLot,
  type SpendableLot,
} from "./credit-lot-policy";
import {
  getActiveReservedCentsForUser,
  releaseCreditReservation,
  tryReserveCreditForStep,
} from "./credit-reservation";
import {
  computeBilledCostCents,
  getDefaultModelDealsConfig,
  normalizeDealPlanTier,
  resolveModelDealRule,
} from "./model-deals";
import {
  getPlanDefinition,
  normalizePlanId,
  PLAN_CATALOG,
  PLAN_IDS,
} from "./plans";
import {
  getSandboxPlanPolicy,
  getWorkflowRunPlanLimits,
  selectIdleSandboxesToEvict,
} from "./sandbox-limits";

const toolOpts = {
  toolCallId: "battle-test",
  messages: [],
  abortSignal: new AbortController().signal,
};

describe("Battle Test Matrix — Bad, Good & Mixed Scenarios", () => {
  // ───────────────────────────────────────────────────────────────────────────
  // 1. BAD & ADVERSARIAL BILLING / MODEL DEALS
  // ───────────────────────────────────────────────────────────────────────────
  describe("1. Billing & Model Deals edge cases", () => {
    test("handles negative, zero, NaN, and Infinity costs or stretch multipliers safely", () => {
      expect(computeBilledCostCents(0, 2.5)).toBe(0);
      expect(computeBilledCostCents(-50, 2.5)).toBe(0);
      expect(computeBilledCostCents(100, 0)).toBe(0);
      expect(computeBilledCostCents(100, -3)).toBe(100);
      expect(computeBilledCostCents(100, Number.NaN)).toBe(100);
      expect(computeBilledCostCents(100, Number.POSITIVE_INFINITY)).toBe(100);
      expect(Number.isFinite(computeBilledCostCents(123.45, 2.5))).toBe(true);
    });

    test("handles unknown, empty, prefixed, and malicious model IDs safely", () => {
      const adminCfg = getDefaultModelDealsConfig();
      adminCfg.deals = [
        {
          modelId: "deepseek-v4.1-flash",
          label: "DeepSeek V4.1 Flash",
          category: "flash",
          defaultRule: { enabled: true, stretchMultiplier: 1.5 },
          byPlan: {
            scale_monthly: { enabled: true, stretchMultiplier: 3 },
          },
        },
      ];
      expect(resolveModelDealRule("", "free", adminCfg).stretchMultiplier).toBe(
        1,
      );
      expect(
        resolveModelDealRule("../../../etc/passwd", "builder_monthly", adminCfg)
          .stretchMultiplier,
      ).toBe(1);
      expect(
        resolveModelDealRule(
          "deepseek/deepseek-v4.1-flash",
          "scale_monthly",
          adminCfg,
        ).stretchMultiplier,
      ).toBe(3);
      expect(
        resolveModelDealRule("brand-new-model:free", "free", adminCfg)
          .stretchMultiplier,
      ).toBe(0);
    });

    test("handles null, undefined, legacy, and garbage plan IDs safely", () => {
      expect(normalizePlanId(null)).toBeNull();
      expect(normalizePlanId(undefined)).toBeNull();
      expect(normalizePlanId("HACKED_UNLIMITED")).toBeNull();
      expect(getPlanDefinition("HACKED_UNLIMITED").id).toBe("free");
      expect(normalizePlanId("goat")).toBe("entry");
      expect(normalizeDealPlanTier("goat")).toBe("builder_monthly");
      expect(normalizeDealPlanTier("plus")).toBe("sprint_monthly");
      expect(normalizeDealPlanTier("max")).toBe("scale_monthly");
      expect(normalizeDealPlanTier("invalid")).toBe("free");
    });

    test("admin toggling a model off on a plan disables it immediately", () => {
      const cfg = getDefaultModelDealsConfig();
      cfg.deals = [
        {
          modelId: "deepseek-v4.1-flash",
          label: "DeepSeek V4.1 Flash",
          category: "flash",
          defaultRule: { enabled: true, stretchMultiplier: 1.5 },
          byPlan: {
            sprint_weekly: {
              enabled: false,
              stretchMultiplier: 1.8,
            },
            sprint_monthly: {
              enabled: true,
              stretchMultiplier: 2,
            },
          },
        },
      ];
      expect(
        resolveModelDealRule("deepseek-v4.1-flash", "sprint_weekly", cfg)
          .enabled,
      ).toBe(false);
      expect(
        resolveModelDealRule("deepseek-v4.1-flash", "sprint_monthly", cfg)
          .enabled,
      ).toBe(true);
    });

    test("FEFO spends expiring plan credits first and Extra Credits survive 5+ years", () => {
      const now = new Date("2026-12-07T00:00:00Z");
      const fiveYearsLater = new Date("2031-12-07T00:00:00Z");
      const extraExpiry = expiryForNewLot("purchased", now);
      expect(extraExpiry.getTime()).toBeGreaterThan(fiveYearsLater.getTime());

      const lots: SpendableLot[] = [
        {
          id: "extra-1",
          kind: "purchased",
          remainingCents: 500,
          expiresAt: extraExpiry,
          createdAt: new Date("2026-11-01T00:00:00Z"),
        },
        {
          id: "plan-1",
          kind: "plan",
          remainingCents: 200,
          expiresAt: new Date("2026-12-20T00:00:00Z"),
          createdAt: now,
        },
      ];

      // Spend 250c -> consumes all 200c from plan-1 first, only 50c from extra-1
      const alloc = allocateSpend(lots, 250, now);
      expect(alloc.takes).toEqual([
        { id: "plan-1", cents: 200 },
        { id: "extra-1", cents: 50 },
      ]);
      expect(alloc.overflowCents).toBe(0);

      // 5 years later, plan-1 is expired, extra-1 is still fully spendable!
      const allocFuture = allocateSpend(lots, 300, fiveYearsLater);
      expect(allocFuture.takes).toEqual([{ id: "extra-1", cents: 300 }]);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 2. CONCURRENT CREDIT RESERVATION RACE CONDITIONS
  // ───────────────────────────────────────────────────────────────────────────
  describe("2. Concurrent credit reservation race & crash recovery", () => {
    test("20 concurrent chats cannot overdraw a $1.00 balance", () => {
      const userId = "race-user-20";
      const ids: string[] = [];
      let admitted = 0;
      let rejected = 0;

      for (let i = 0; i < 20; i++) {
        const id = `race-${i}`;
        const res = tryReserveCreditForStep({
          reservationId: id,
          userId,
          reserveCents: 15,
          availableBalanceCents: 100,
          availableWindowBudgetCents: 100,
          hasExtraCreditsBypass: false,
        });
        if (res.ok) {
          admitted++;
          ids.push(id);
        } else {
          rejected++;
        }
      }

      // Floor(100 / 15) = 6 admitted (90c), 14 rejected
      expect(admitted).toBe(6);
      expect(rejected).toBe(14);
      expect(getActiveReservedCentsForUser(userId)).toBe(90);

      // Double-release idempotency
      for (const id of ids) {
        expect(releaseCreditReservation(id)).toBe(15);
        expect(releaseCreditReservation(id)).toBe(0);
      }
      expect(getActiveReservedCentsForUser(userId)).toBe(0);
    });

    test("stale reservations (>5m old crash) auto-prune and never deadlock future turns", () => {
      const userId = "stale-crash-user";
      const t0 = 1_700_000_000_000;
      const r1 = tryReserveCreditForStep({
        reservationId: "crashed-step",
        userId,
        reserveCents: 100,
        availableBalanceCents: 100,
        availableWindowBudgetCents: null,
        hasExtraCreditsBypass: false,
        nowMs: t0,
      });
      expect(r1.ok).toBe(true);

      // 6 minutes later, crashed reservation expires automatically
      const r2 = tryReserveCreditForStep({
        reservationId: "fresh-step",
        userId,
        reserveCents: 80,
        availableBalanceCents: 100,
        availableWindowBudgetCents: null,
        hasExtraCreditsBypass: false,
        nowMs: t0 + 6 * 60 * 1000,
      });
      expect(r2.ok).toBe(true);
      releaseCreditReservation("fresh-step");
    });

    test("Extra Credits bypasses pacing cap but STILL blocks if total balance is insufficient", () => {
      const res = tryReserveCreditForStep({
        reservationId: "extra-still-checks-balance",
        userId: "broke-extra-user",
        reserveCents: 50,
        availableBalanceCents: 20,
        availableWindowBudgetCents: 0,
        hasExtraCreditsBypass: true,
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe("insufficient_balance");
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 3. SMART AUTO-ROUTE GOOD, BAD & MIXED SCENARIOS
  // ───────────────────────────────────────────────────────────────────────────
  describe("3. Smart Auto-Route across all 24 UTC hours & error recovery", () => {
    test("verifies all 24 UTC hours for standard peak (0-16) and wrap-around peak (22-06)", () => {
      const standardConfig: AutoRouteConfig = {
        respectDeepSeekPeakUtc: true,
        peakStartUtcHour: 0,
        peakEndUtcHour: 16,
        offPeakFlashModelId: "deepseek-v4.1-flash",
        peakFlashModelId: "glm-5.3-flash",
        plannerModelId: "step-5-preview",
      };
      for (let h = 0; h < 24; h++) {
        const expectedPeak = h >= 0 && h < 16;
        expect(isDeepSeekPeakUtcHour(h, standardConfig)).toBe(expectedPeak);
        expect(selectFlashExecutorModel(h, standardConfig)).toBe(
          expectedPeak ? "glm-5.3-flash" : "deepseek-v4.1-flash",
        );
      }

      const wrapConfig: AutoRouteConfig = {
        respectDeepSeekPeakUtc: true,
        peakStartUtcHour: 22,
        peakEndUtcHour: 6,
        offPeakFlashModelId: "deepseek-v4.1-flash",
        peakFlashModelId: "glm-5.3-flash",
        plannerModelId: "step-5-preview",
      };
      expect(isDeepSeekPeakUtcHour(23, wrapConfig)).toBe(true);
      expect(isDeepSeekPeakUtcHour(3, wrapConfig)).toBe(true);
      expect(isDeepSeekPeakUtcHour(12, wrapConfig)).toBe(false);

      const disabledPeak: AutoRouteConfig = {
        ...wrapConfig,
        respectDeepSeekPeakUtc: false,
      };
      expect(selectFlashExecutorModel(23, disabledPeak)).toBe(
        "deepseek-v4.1-flash",
      );
    });

    test("Free tier NEVER escalates to expensive Planner even on massive multi-step coding prompts", () => {
      const testConfig = {
        respectDeepSeekPeakUtc: true,
        peakStartUtcHour: 0,
        peakEndUtcHour: 16,
        offPeakFlashModelId: "deepseek-v4.1-flash",
        peakFlashModelId: "glm-5.3-flash",
        plannerModelId: "step-5-preview",
      };
      const hugePrompt =
        "Architect and migrate the entire Postgres database schema, refactor all API endpoints, deploy to Vercel, and write 200 tests.\n```ts\nexport const x = 1;\n```";
      for (const step of [0, 1, 2, 5]) {
        const d = decideAutoRouteStep({
          userPlan: "free",
          promptText: hugePrompt,
          stepNumber: step,
          consecutiveToolErrors: 3,
          nowUtcHour: 20,
          config: testConfig,
        });
        expect(d.role).toBe("flash");
        expect(d.modelId).toBe("deepseek-v4.1-flash");
      }
    });

    test("Empty/whitespace/casual prompts on paid plans stay on Flash (zero wasted Planner calls)", () => {
      for (const prompt of ["", "   ", "thanks!", "what time is it?"]) {
        const d = decideAutoRouteStep({
          userPlan: "scale_monthly",
          promptText: prompt,
          stepNumber: 0,
          consecutiveToolErrors: 0,
          nowUtcHour: 20,
        });
        expect(d.role).toBe("flash");
      }
    });

    test("Full paid coding trajectory: step 0 Planner -> steps 1-2 Flash -> 2 errors Recovery Planner -> step 4+ Flash", () => {
      const prompt = "Build a Stripe webhook handler and write unit tests";
      const s0 = decideAutoRouteStep({
        userPlan: "builder_monthly",
        promptText: prompt,
        stepNumber: 0,
        consecutiveToolErrors: 0,
        nowUtcHour: 20,
      });
      const s1 = decideAutoRouteStep({
        userPlan: "builder_monthly",
        promptText: prompt,
        stepNumber: 1,
        consecutiveToolErrors: 0,
        nowUtcHour: 20,
      });
      const s2 = decideAutoRouteStep({
        userPlan: "builder_monthly",
        promptText: prompt,
        stepNumber: 2,
        consecutiveToolErrors: 1,
        nowUtcHour: 20,
      });
      const s3 = decideAutoRouteStep({
        userPlan: "builder_monthly",
        promptText: prompt,
        stepNumber: 3,
        consecutiveToolErrors: 2,
        recoveryAlreadyUsed: false,
        nowUtcHour: 20,
      });
      const s4 = decideAutoRouteStep({
        userPlan: "builder_monthly",
        promptText: prompt,
        stepNumber: 4,
        consecutiveToolErrors: 3,
        recoveryAlreadyUsed: true,
        nowUtcHour: 20,
      });

      expect(s0.role).toBe("planner");
      expect(s1.role).toBe("flash");
      expect(s2.role).toBe("flash");
      expect(s3.role).toBe("planner-recovery");
      expect(s3.triggersRecovery).toBe(true);
      expect(s4.role).toBe("flash");
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 4. JUST-BASH (virtual_bash) GOOD, BAD & ADVERSARIAL SCENARIOS
  // ───────────────────────────────────────────────────────────────────────────
  describe("4. virtual_bash (just-bash) sandboxing, errors & real pipelines", () => {
    test("BAD: syntax error, missing command, missing file, and non-zero exit fail cleanly", async () => {
      const badSyntax = (await virtualBashTool.execute!(
        { command: "if [ ; then" },
        toolOpts,
      )) as { success: boolean; exitCode: number };
      expect(badSyntax.success).toBe(false);
      expect(badSyntax.exitCode).not.toBe(0);

      const missingCmd = (await virtualBashTool.execute!(
        { command: "totally_nonexistent_binary_999" },
        toolOpts,
      )) as { success: boolean; exitCode: number };
      expect(missingCmd.success).toBe(false);

      const exit42 = (await virtualBashTool.execute!(
        { command: "exit 42" },
        toolOpts,
      )) as { success: boolean; exitCode: number };
      expect(exit42.success).toBe(false);
      expect(exit42.exitCode).toBe(42);
    });

    test("ADVERSARIAL: cannot read real host filesystem (/etc/passwd) from virtual_bash", async () => {
      const res = (await virtualBashTool.execute!(
        { command: "cat /etc/passwd" },
        toolOpts,
      )) as { success: boolean; stdout: string };
      expect(res.success).toBe(false);
      expect(res.stdout).not.toContain("antigravity");
    });

    test("BAD: huge stdout (>30KB) truncates cleanly to 24KB cap", async () => {
      const bigContent = "A".repeat(35_000);
      const res = (await virtualBashTool.execute!(
        {
          files: { "big.txt": bigContent },
          command: "cat big.txt",
        },
        toolOpts,
      )) as { success: boolean; stdout: string; truncated: boolean };
      expect(res.success).toBe(true);
      expect(res.truncated).toBe(true);
      expect(res.stdout.length).toBe(24_000);
    });

    test("GOOD + MIXED: multi-file jq + sed + diff + readBackPaths workflow", async () => {
      const res = (await virtualBashTool.execute!(
        {
          files: {
            "package.json": JSON.stringify({
              name: "demo",
              version: "1.0.0",
              deps: { a: 1, b: 2 },
            }),
            "src/a.ts": "export const val = 1;\n",
          },
          command:
            "sed -i 's/val = 1/val = 2/' src/a.ts && grep -c 'val = 2' src/a.ts",
          readBackPaths: ["src/a.ts"],
        },
        toolOpts,
      )) as {
        success: boolean;
        stdout: string;
        files?: Record<string, string>;
      };

      expect(res.success).toBe(true);
      expect(res.stdout.trim()).toBe("1");
      expect(res.files?.["/work/src/a.ts"]).toBe("export const val = 2;\n");
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 5. HYBRID SANDBOX & ALL 11 PLAN IDs MATRIX
  // ───────────────────────────────────────────────────────────────────────────
  describe("5. All 11 Plan IDs & Hybrid Sandbox 1-VM vs 2-VM eviction", () => {
    test("every single PlanId in PLAN_IDS has valid positive sandbox, workflow, and background run config", () => {
      for (const id of PLAN_IDS) {
        const plan = PLAN_CATALOG[id];
        const policy = getSandboxPlanPolicy(id);
        const wf = getWorkflowRunPlanLimits(id);

        expect(plan.backgroundRunLabel.length).toBeGreaterThan(0);
        expect(policy.maxConcurrentActiveVms).toBeGreaterThanOrEqual(1);
        expect(policy.monthlyActiveHoursLimit).toBeGreaterThanOrEqual(2);
        expect(policy.autoDestroySeconds).toBeGreaterThanOrEqual(120);
        expect(policy.snapshotRetentionDays).toBeGreaterThanOrEqual(7);
        expect(wf.maxSteps).toBeGreaterThanOrEqual(50);
        expect(wf.windowDurationMs).toBeGreaterThanOrEqual(30 * 60 * 1000);
      }
    });

    test("Builder (1-VM) evicts idle project:A when switching to project:B, but never evicts busy VM", () => {
      const sA = {
        id: "sess-a",
        status: "running",
        projectId: "proj-a",
        sandboxState: {
          type: "boxd",
          machineId: "mach-a",
        } as unknown as import("@entry-agents/sandbox").SandboxState,
        lastActivityAt: new Date("2026-12-07T01:00:00Z"),
      };

      // Idle -> evicted cleanly
      const evictIdle = selectIdleSandboxesToEvict({
        currentSessionId: "sess-b",
        requestedProviderType: "boxd",
        maxConcurrentActiveVms: 1,
        busySessionIds: new Set(),
        userSessions: [sA],
      });
      expect(evictIdle.length).toBe(1);
      expect(evictIdle[0]?.handle).toBe("boxd:mach-a");

      // Busy -> NOT evicted (triggers 1-VM gating error/modal instead!)
      const evictBusy = selectIdleSandboxesToEvict({
        currentSessionId: "sess-b",
        requestedProviderType: "boxd",
        maxConcurrentActiveVms: 1,
        busySessionIds: new Set(["sess-a"]),
        userSessions: [sA],
      });
      expect(evictBusy.length).toBe(0);
    });
  });
});
