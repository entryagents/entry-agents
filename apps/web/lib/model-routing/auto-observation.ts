import type { ShadowState } from "./snap-decision";

const AUTO_REASONS = [
  "free-tier-flash-direct",
  "scaledown-classified-fast",
  "simple-prompt-flash-direct",
  "scaledown-classified-planner",
  "step-0-planner",
  "consecutive-tool-errors-recovery",
  "pinned-flash-executor",
] as const;
type AutoReason = (typeof AUTO_REASONS)[number];

export type AutoDecisionObservation = {
  version: 1;
  source: "legacy-auto";
  snapStatus: "not_dispatched";
  features: ShadowState;
  classifier: "scaledown-fast" | "scaledown-planner" | "local";
  role: "flash" | "planner" | "planner-recovery";
  reason: AutoReason;
  proposedModelId: string | null;
  admittedModelId: string;
  fallback: boolean;
  windowRestricted: boolean;
};

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
function validModelId(value: unknown): value is string {
  return typeof value === "string" && MODEL_ID.test(value) && !/\s/.test(value);
}
const HINTS = [
  "conversation",
  "coding",
  "review",
  "research",
  "creative",
  "other",
];
const BANDS = [
  "empty",
  "under_1",
  "1_to_5",
  "5_to_25",
  "25_or_more",
  "unknown",
];
const PERCENTAGES = [0, 25, 50, 75, 100, null];

/** Reconstruct the exact allowlisted subset at the storage boundary. No
 * transcript, raw prompt, provider response, user identity, or arbitrary
 * classifier output can enter the observation JSON. The legacy engine
 * did not call Snap; derived features are not labeled as a Snap request. */
export function sanitizeAutoDecisionObservation(
  value: AutoDecisionObservation,
): AutoDecisionObservation | null {
  if (
    !value ||
    value.version !== 1 ||
    value.source !== "legacy-auto" ||
    value.snapStatus !== "not_dispatched" ||
    !value.features ||
    value.features.version !== 1 ||
    !value.features.task ||
    !value.features.budget ||
    !["short", "medium", "long"].includes(value.features.task.length) ||
    !Array.isArray(value.features.task.hints) ||
    value.features.task.hints.length < 1 ||
    value.features.task.hints.length > 6 ||
    new Set(value.features.task.hints).size !==
      value.features.task.hints.length ||
    !value.features.task.hints.every((hint) => HINTS.includes(hint)) ||
    !BANDS.includes(value.features.budget.balanceBand) ||
    !PERCENTAGES.includes(value.features.budget.fiveHourRemainingPercent) ||
    !PERCENTAGES.includes(value.features.budget.weeklyRemainingPercent) ||
    !PERCENTAGES.includes(value.features.budget.cycleRemainingPercent) ||
    !["scaledown-fast", "scaledown-planner", "local"].includes(
      value.classifier,
    ) ||
    !["flash", "planner", "planner-recovery"].includes(value.role) ||
    !AUTO_REASONS.includes(value.reason) ||
    (value.proposedModelId !== null && !validModelId(value.proposedModelId)) ||
    !validModelId(value.admittedModelId) ||
    typeof value.windowRestricted !== "boolean"
  )
    return null;
  return {
    version: 1,
    source: "legacy-auto",
    snapStatus: "not_dispatched",
    features: {
      version: 1,
      task: {
        length: value.features.task.length,
        hints: [...value.features.task.hints],
      },
      budget: {
        balanceBand: value.features.budget.balanceBand,
        fiveHourRemainingPercent:
          value.features.budget.fiveHourRemainingPercent,
        weeklyRemainingPercent: value.features.budget.weeklyRemainingPercent,
        cycleRemainingPercent: value.features.budget.cycleRemainingPercent,
      },
    },
    classifier: value.classifier,
    role: value.role,
    reason: value.reason,
    proposedModelId: value.proposedModelId,
    admittedModelId: value.admittedModelId,
    fallback: value.proposedModelId !== value.admittedModelId,
    windowRestricted: value.windowRestricted,
  };
}
