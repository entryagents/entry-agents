export interface AutoRouteConfig {
  respectDeepSeekPeakUtc: boolean;
  peakStartUtcHour: number;
  peakEndUtcHour: number;
  offPeakFlashModelId: string;
  peakFlashModelId: string;
  plannerModelId: string;
}

/**
 * Dynamic defaults: no hardcoded model IDs.
 * Auto Mode resolves concrete models at runtime from the live enabled gateway
 * catalog (`availableModels`), optionally honoring admin-configured overrides
 * only when those models are currently enabled.
 */
export const DEFAULT_AGENT_AUTO_ROUTE_CONFIG: AutoRouteConfig = {
  respectDeepSeekPeakUtc: true,
  peakStartUtcHour: 0,
  peakEndUtcHour: 16,
  offPeakFlashModelId: "",
  peakFlashModelId: "",
  plannerModelId: "",
};

export interface AutoRouteCandidateModel {
  id: string;
  name?: string | null;
  isLatest?: boolean;
  isDefault?: boolean;
  supportsReasoningEffort?: boolean;
  capabilities?: string[];
  cost?: {
    input?: number;
    output?: number;
  } | null;
}

export interface AutoRouteDecisionInput {
  userPlan: string | null | undefined;
  promptText: string;
  stepNumber: number;
  consecutiveToolErrors: number;
  recoveryAlreadyUsed?: boolean;
  nowUtcHour?: number;
  config?: AutoRouteConfig;
  /**
   * Live enabled models from the gateway catalog. When provided, Auto Mode
   * validates any configured overrides against this list and dynamically
   * selects the best fast/planner models if overrides are unset or disabled.
   */
  availableModels?: readonly AutoRouteCandidateModel[];
  /**
   * Optional complexity label from ScaleDown Classify (`fast` | `planner`).
   * Overrides the local regex heuristic when present.
   */
  classifiedComplexity?: "fast" | "planner" | null;
}

export interface AutoRouteDecision {
  modelId: string;
  role: "flash" | "planner" | "planner-recovery";
  reason: string;
  triggersRecovery: boolean;
}

const MULTI_STEP_CODING_RE =
  /\b(build|implement|refactor|migrate|architect|fix|debug|create|upgrade|deploy|test|schema|database|api|endpoint|component|modal|dashboard|sandbox|workflow|pipeline|integration|pr|pull request|commit)\b/i;

const FAST_MODEL_HINT_RE =
  /\b(flash|mini|haiku|lite|fast|nano|small|instant|turbo)\b|[:/-](flash|mini|lite|free)\b/i;

const PLANNER_MODEL_HINT_RE =
  /\b(opus|sonnet|pro|max|preview|reason|thinking|coder|plus|large)\b/i;

function getCombinedModelCost(model: AutoRouteCandidateModel): number | null {
  const input = model.cost?.input;
  const output = model.cost?.output;
  if (typeof input === "number" && typeof output === "number") {
    return input + output;
  }
  if (typeof input === "number") return input;
  if (typeof output === "number") return output;
  return null;
}

function pickDynamicFlashModelId(
  availableModels: readonly AutoRouteCandidateModel[],
  preferredId: string,
): string {
  const liveIds = new Set(availableModels.map((m) => m.id));
  if (preferredId && liveIds.has(preferredId)) {
    return preferredId;
  }
  if (availableModels.length === 0) {
    return preferredId;
  }

  // Score each live model for fast/cheap execution:
  // 1. Models explicitly named flash/mini/lite/fast or free
  // 2. Lowest blended token cost when pricing metadata is available
  // 3. Fallback to first available model
  const scored = availableModels.map((model, index) => {
    const label = `${model.id} ${model.name ?? ""}`;
    const isFastNamed = FAST_MODEL_HINT_RE.test(label);
    const cost = getCombinedModelCost(model);
    return { model, index, isFastNamed, cost };
  });

  scored.sort((a, b) => {
    if (a.isFastNamed !== b.isFastNamed) {
      return a.isFastNamed ? -1 : 1;
    }
    if (a.cost !== null && b.cost !== null && a.cost !== b.cost) {
      return a.cost - b.cost;
    }
    if (a.cost !== null && b.cost === null) return -1;
    if (a.cost === null && b.cost !== null) return 1;
    return a.index - b.index;
  });

  return scored[0]?.model.id ?? availableModels[0]?.id ?? "";
}

function pickDynamicPlannerModelId(
  availableModels: readonly AutoRouteCandidateModel[],
  preferredId: string,
  flashModelId: string,
): string {
  const liveIds = new Set(availableModels.map((m) => m.id));
  if (preferredId && liveIds.has(preferredId)) {
    return preferredId;
  }
  if (availableModels.length === 0) {
    return preferredId;
  }
  if (availableModels.length === 1) {
    return availableModels[0]?.id ?? "";
  }

  // Score each live model for planning/reasoning strength:
  // 1. Supports reasoning effort or carries planner/flagship naming hints
  // 2. Marked `isLatest` or `isDefault`
  // 3. Higher capability tier (higher cost when non-fast)
  // 4. Prefer a distinct model from flash when multiple models are enabled
  const scored = availableModels.map((model, index) => {
    const label = `${model.id} ${model.name ?? ""}`;
    const isFastNamed = FAST_MODEL_HINT_RE.test(label);
    const isPlannerNamed = PLANNER_MODEL_HINT_RE.test(label);
    const hasReasoning =
      model.supportsReasoningEffort === true ||
      model.capabilities?.includes("reasoning") === true;
    const cost = getCombinedModelCost(model) ?? 0;

    let score = 0;
    if (hasReasoning) score += 40;
    if (isPlannerNamed) score += 30;
    if (model.isLatest) score += 20;
    if (model.isDefault) score += 10;
    if (!isFastNamed) score += 15;
    if (model.id !== flashModelId) score += 5;

    return { model, index, score, cost };
  });

  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    if (a.cost !== b.cost) return b.cost - a.cost;
    return a.index - b.index;
  });

  return scored[0]?.model.id ?? availableModels[0]?.id ?? "";
}

/**
 * Resolves concrete flash and planner model IDs dynamically from the live
 * enabled model catalog. Any admin override in `config` is respected ONLY if
 * that model is still present in `availableModels`.
 */
export function resolveDynamicAutoModels(
  availableModels: readonly AutoRouteCandidateModel[],
  config: AutoRouteConfig = DEFAULT_AGENT_AUTO_ROUTE_CONFIG,
  utcHour: number = new Date().getUTCHours(),
): { flashModelId: string; plannerModelId: string } {
  const preferredFlash = selectFlashExecutorModel(utcHour, config);
  const flashModelId = pickDynamicFlashModelId(availableModels, preferredFlash);
  const plannerModelId = pickDynamicPlannerModelId(
    availableModels,
    config.plannerModelId,
    flashModelId,
  );
  return { flashModelId, plannerModelId };
}

export function isDeepSeekPeakUtcHour(
  utcHour: number,
  config: AutoRouteConfig = DEFAULT_AGENT_AUTO_ROUTE_CONFIG,
): boolean {
  if (!config.respectDeepSeekPeakUtc) return false;
  const start = config.peakStartUtcHour;
  const end = config.peakEndUtcHour;
  if (start <= end) {
    return utcHour >= start && utcHour < end;
  }
  return utcHour >= start || utcHour < end;
}

export function selectFlashExecutorModel(
  utcHour: number = new Date().getUTCHours(),
  config: AutoRouteConfig = DEFAULT_AGENT_AUTO_ROUTE_CONFIG,
): string {
  const primary = isDeepSeekPeakUtcHour(utcHour, config)
    ? config.peakFlashModelId
    : config.offPeakFlashModelId;
  const fallback = isDeepSeekPeakUtcHour(utcHour, config)
    ? config.offPeakFlashModelId
    : config.peakFlashModelId;
  return primary || fallback || "";
}

export function isComplexCodingPrompt(promptText: string): boolean {
  const trimmed = promptText.trim();
  if (trimmed.length >= 180) return true;
  if (trimmed.includes("```")) return true;
  return MULTI_STEP_CODING_RE.test(trimmed);
}

/**
 * Smart Auto-Route (Planner + Flash Executor):
 * - Zero hardcoded model IDs: resolves against live `availableModels` so adding
 *   or removing models in admin works automatically.
 * - Free tier or simple/short prompts: route directly to Flash.
 * - Paid multi-step coding tasks:
 *   - Step 0: Planner/reasoning model to inspect context and produce a concise plan.
 *   - Step >= 1: Pinned to Flash executor to preserve prompt-cache hits.
 *   - Recovery: If >= 2 consecutive tool errors occur and recovery hasn't fired yet,
 *     route 1 recovery step back to the Planner, then return to Flash.
 */
export function decideAutoRouteStep(
  input: AutoRouteDecisionInput,
): AutoRouteDecision {
  const config = input.config ?? DEFAULT_AGENT_AUTO_ROUTE_CONFIG;
  const utcHour = input.nowUtcHour ?? new Date().getUTCHours();

  const resolved = input.availableModels
    ? resolveDynamicAutoModels(input.availableModels, config, utcHour)
    : {
        flashModelId: selectFlashExecutorModel(utcHour, config),
        plannerModelId:
          config.plannerModelId || selectFlashExecutorModel(utcHour, config),
      };

  const flashModelId = resolved.flashModelId;
  const plannerModelId = resolved.plannerModelId || flashModelId;
  const isFree = !input.userPlan || input.userPlan === "free";

  if (isFree) {
    return {
      modelId: flashModelId,
      role: "flash",
      reason: "free-tier-flash-direct",
      triggersRecovery: false,
    };
  }

  const isComplex =
    input.classifiedComplexity === "planner"
      ? true
      : input.classifiedComplexity === "fast"
        ? false
        : isComplexCodingPrompt(input.promptText);

  if (!isComplex) {
    return {
      modelId: flashModelId,
      role: "flash",
      reason:
        input.classifiedComplexity === "fast"
          ? "scaledown-classified-fast"
          : "simple-prompt-flash-direct",
      triggersRecovery: false,
    };
  }

  if (input.stepNumber === 0) {
    return {
      modelId: plannerModelId,
      role: "planner",
      reason:
        input.classifiedComplexity === "planner"
          ? "scaledown-classified-planner"
          : "step-0-planner",
      triggersRecovery: false,
    };
  }

  if (input.consecutiveToolErrors >= 2 && !input.recoveryAlreadyUsed) {
    return {
      modelId: plannerModelId,
      role: "planner-recovery",
      reason: "consecutive-tool-errors-recovery",
      triggersRecovery: true,
    };
  }

  return {
    modelId: flashModelId,
    role: "flash",
    reason: "pinned-flash-executor",
    triggersRecovery: false,
  };
}
