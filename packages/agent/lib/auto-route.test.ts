import { describe, expect, test } from "bun:test";
import {
  DEFAULT_AGENT_AUTO_ROUTE_CONFIG,
  decideAutoRouteStep,
  resolveDynamicAutoModels,
  type AutoRouteCandidateModel,
} from "./auto-route";

const LIVE_CATALOG: AutoRouteCandidateModel[] = [
  {
    id: "particle-1",
    name: "Particle 1",
    supportsReasoningEffort: true,
    isLatest: true,
    cost: { input: 2.5, output: 10 },
  },
  {
    id: "qwen3.8-flash:free",
    name: "Qwen 3.8 Flash",
    cost: { input: 0, output: 0 },
  },
  {
    id: "mimo-v2.6-flash:free",
    name: "MiMo v2.6 Flash",
    cost: { input: 0, output: 0 },
  },
];

describe("Dynamic Auto Mode", () => {
  test("DEFAULT_AGENT_AUTO_ROUTE_CONFIG has zero hardcoded model IDs", () => {
    expect(DEFAULT_AGENT_AUTO_ROUTE_CONFIG.offPeakFlashModelId).toBe("");
    expect(DEFAULT_AGENT_AUTO_ROUTE_CONFIG.peakFlashModelId).toBe("");
    expect(DEFAULT_AGENT_AUTO_ROUTE_CONFIG.plannerModelId).toBe("");
  });

  test("dynamically selects flash and planner from live catalog when config is empty", () => {
    const resolved = resolveDynamicAutoModels(LIVE_CATALOG);
    expect(resolved.flashModelId).toBe("qwen3.8-flash:free");
    expect(resolved.plannerModelId).toBe("particle-1");
  });

  test("automatically adapts when a previously configured model is removed/disabled", () => {
    const staleConfig = {
      ...DEFAULT_AGENT_AUTO_ROUTE_CONFIG,
      offPeakFlashModelId: "removed-old-flash",
      peakFlashModelId: "removed-old-peak-flash",
      plannerModelId: "removed-old-planner",
    };

    const decision = decideAutoRouteStep({
      userPlan: "builder_monthly",
      promptText: "Implement a new Postgres migration and API endpoint",
      stepNumber: 0,
      consecutiveToolErrors: 0,
      config: staleConfig,
      availableModels: LIVE_CATALOG,
    });

    expect(decision.role).toBe("planner");
    expect(decision.modelId).toBe("particle-1");
  });

  test("honors ScaleDown classifiedComplexity over regex heuristics", () => {
    const fastOverride = decideAutoRouteStep({
      userPlan: "builder_monthly",
      promptText: "What does the deploy button do?",
      stepNumber: 0,
      consecutiveToolErrors: 0,
      availableModels: LIVE_CATALOG,
      classifiedComplexity: "fast",
    });
    expect(fastOverride.role).toBe("flash");
    expect(fastOverride.reason).toBe("scaledown-classified-fast");
    expect(fastOverride.modelId).toBe("qwen3.8-flash:free");

    const plannerOverride = decideAutoRouteStep({
      userPlan: "builder_monthly",
      promptText: "Check why payments are failing",
      stepNumber: 0,
      consecutiveToolErrors: 0,
      availableModels: LIVE_CATALOG,
      classifiedComplexity: "planner",
    });
    expect(plannerOverride.role).toBe("planner");
    expect(plannerOverride.reason).toBe("scaledown-classified-planner");
    expect(plannerOverride.modelId).toBe("particle-1");
  });
});
