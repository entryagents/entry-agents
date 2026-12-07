export interface AutoRouteConfig {
  respectDeepSeekPeakUtc: boolean;
  peakStartUtcHour: number;
  peakEndUtcHour: number;
  offPeakFlashModelId: string;
  peakFlashModelId: string;
  plannerModelId: string;
}

export const DEFAULT_AGENT_AUTO_ROUTE_CONFIG: AutoRouteConfig = {
  respectDeepSeekPeakUtc: true,
  peakStartUtcHour: 0,
  peakEndUtcHour: 16,
  offPeakFlashModelId: "deepseek-v4.1-flash",
  peakFlashModelId: "glm-5.3-flash",
  plannerModelId: "step-5-preview",
};

export interface AutoRouteDecisionInput {
  userPlan: string | null | undefined;
  promptText: string;
  stepNumber: number;
  consecutiveToolErrors: number;
  recoveryAlreadyUsed?: boolean;
  nowUtcHour?: number;
  config?: AutoRouteConfig;
}

export interface AutoRouteDecision {
  modelId: string;
  role: "flash" | "planner" | "planner-recovery";
  reason: string;
  triggersRecovery: boolean;
}

const MULTI_STEP_CODING_RE =
  /\b(build|implement|refactor|migrate|architect|fix|debug|create|upgrade|deploy|test|schema|database|api|endpoint|component|modal|dashboard|sandbox|workflow|pipeline|integration|pr|pull request|commit)\b/i;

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
  return isDeepSeekPeakUtcHour(utcHour, config)
    ? config.peakFlashModelId
    : config.offPeakFlashModelId;
}

export function isComplexCodingPrompt(promptText: string): boolean {
  const trimmed = promptText.trim();
  if (trimmed.length >= 180) return true;
  if (trimmed.includes("```")) return true;
  return MULTI_STEP_CODING_RE.test(trimmed);
}

/**
 * Smart Auto-Route (Planner + Flash Executor):
 * - Free tier or simple/short prompts: route directly to Flash (respecting DeepSeek Peak UTC).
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
  const flashModelId = selectFlashExecutorModel(utcHour, config);
  const isFree = !input.userPlan || input.userPlan === "free";

  if (isFree) {
    return {
      modelId: flashModelId,
      role: "flash",
      reason: "free-tier-flash-direct",
      triggersRecovery: false,
    };
  }

  if (!isComplexCodingPrompt(input.promptText)) {
    return {
      modelId: flashModelId,
      role: "flash",
      reason: "simple-prompt-flash-direct",
      triggersRecovery: false,
    };
  }

  if (input.stepNumber === 0) {
    return {
      modelId: config.plannerModelId,
      role: "planner",
      reason: "step-0-planner",
      triggersRecovery: false,
    };
  }

  if (input.consecutiveToolErrors >= 2 && !input.recoveryAlreadyUsed) {
    return {
      modelId: config.plannerModelId,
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
