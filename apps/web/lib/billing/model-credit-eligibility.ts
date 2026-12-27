import type { PlanDefinition } from "./plans";

export function evaluateFreeTierCapacity(gate: {
  enabled: boolean;
  reason: string | null;
}): {
  blockedCode: "FREE_TIER_TEMPORARILY_DISABLED";
  blockedNotice: string;
} | null {
  if (gate.enabled) return null;
  return {
    blockedCode: "FREE_TIER_TEMPORARILY_DISABLED",
    blockedNotice:
      gate.reason ||
      "We're at capacity right now -- please check back in a little while.",
  };
}

/**
 * Existing non-admin requested-model and total-credit decision. The caller
 * owns verified admin/expiry/concurrency, Free capacity/message checks, and
 * parsing platform model configuration before this point. It must still
 * perform applicable pacing and actual model resolution afterwards. This
 * is not authorization for a concrete provider effect or fallback model.
 */
export function evaluateNonAdminModelCredit(input: {
  modelAccess: PlanDefinition["modelAccess"];
  selectedModelId: string | null;
  freeModelConfig: {
    allowAll: boolean;
    allowedModelIds: string[];
    primaryModelId: string | null;
  };
  balanceCents: number;
}):
  | {
      blockedCode: "MODEL_PLAN_REQUIRED" | "PLAN_BALANCE_EXHAUSTED";
      blockedNotice: string;
    }
  | { selectedModelId: string | null; freeAllowedModelIds: string[] | null } {
  let selectedModelId = input.selectedModelId;
  let freeAllowedModelIds: string[] | null = null;
  if (input.modelAccess === "starter-only" && !input.freeModelConfig.allowAll) {
    freeAllowedModelIds = input.freeModelConfig.allowedModelIds;
    if (freeAllowedModelIds.length === 0) {
      return {
        blockedCode: "MODEL_PLAN_REQUIRED",
        blockedNotice:
          "This model requires a paid plan. Upgrade your plan to chat with paid models.",
      };
    }
    if (!selectedModelId)
      selectedModelId = input.freeModelConfig.primaryModelId;
    const isAllowed =
      selectedModelId !== null && freeAllowedModelIds.includes(selectedModelId);
    if (!isAllowed) {
      return {
        blockedCode: "MODEL_PLAN_REQUIRED",
        blockedNotice:
          "This model requires a paid plan. Upgrade your plan to chat with paid models.",
      };
    }
  }

  if (input.balanceCents <= 0) {
    return {
      blockedCode: "PLAN_BALANCE_EXHAUSTED",
      blockedNotice:
        input.modelAccess === "starter-only"
          ? "Your free tier allowance has ended. Please upgrade your plan to continue using Entry."
          : "Your credit balance is exhausted. Please add credits or upgrade your plan to continue chatting.",
    };
  }
  return { selectedModelId, freeAllowedModelIds };
}
