/**
 * Dormant scheduled-occurrence run-entry contract.
 *
 * Shape validation is not authorization. A marked turn cannot enter the
 * compatibility worker until exact durable App/World ownership, billing and
 * effect admission are connected and reviewed together. No runtime enablement.
 */
export type ManagedOccurrenceLaunch = Readonly<{
  occurrenceId: string;
  launchToken: string;
}>;

type Scope = Readonly<{
  occurrenceId: string;
  launchToken: string;
  workflowRunId: string;
  ownerId: string;
  automationId: string;
  automationRunId: string;
  sessionId: string;
  chatId: string;
  userMessageId: string;
  modelId: string;
  reasoningEffort: string | null;
  parts: ReadonlyArray<{ type: "text"; text: string }>;
}>;

export type ManagedOccurrenceEntry =
  | { kind: "legacy" }
  | { kind: "held" }
  | { kind: "marked"; scope: Scope };

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[\w-]{1,200}$/.test(value);

/** Deterministic and side-effect-free; safe in the Workflow VM. Never interpret
 * a malformed (including explicitly undefined) marker as a legacy request. */
export function classifyManagedOccurrenceRunEntry(
  options: unknown,
  workflowRunId: string,
): ManagedOccurrenceEntry {
  const held = { kind: "held" } as const;
  if (!object(options)) return held;
  if (!("managedOccurrenceLaunch" in options)) return { kind: "legacy" };
  const marker = options.managedOccurrenceLaunch;
  if (
    !object(marker) ||
    Object.keys(marker).length !== 2 ||
    typeof marker.occurrenceId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      marker.occurrenceId,
    ) ||
    typeof marker.launchToken !== "string" ||
    !/^[0-9a-f]{64}$/.test(marker.launchToken) ||
    !/^wrun_[0-9A-HJKMNP-TV-Z]{26}$/.test(workflowRunId) ||
    !id(options.userId) ||
    !id(options.automationId) ||
    !id(options.automationRunId) ||
    !id(options.sessionId) ||
    !id(options.chatId) ||
    !id(options.assistantId) ||
    typeof options.overrideModelId !== "string" ||
    options.overrideModelId.length === 0 ||
    options.overrideModelId.length > 200 ||
    (options.overrideReasoningEffort !== null &&
      typeof options.overrideReasoningEffort !== "string") ||
    options.authSession !== null ||
    options.inputMessagesPersisted !== true ||
    options.unattended !== true ||
    options.sandboxFreeOnly !== true ||
    options.autoCommitEnabled !== false ||
    options.autoCreatePrEnabled !== false
  )
    return held;
  // The first staged occurrence is neither a continuation nor a PR review,
  // and cannot smuggle alternate model/agent authorization around this gate.
  for (const field of [
    "isContinuationSegment",
    "previousWorkflowRunId",
    "segmentHandoffIntentId",
    "prReviewRunId",
    "managedReviewOriginRunId",
    "isMentionCustomTask",
    "agentOptions",
    "teamRoleModels",
    "selectedModelId",
    "modelId",
    "modelCreditTariff",
    "billedTurnSpendMicros",
    "continuationModelProjection",
  ])
    if (options[field] !== undefined) return held;

  const messages = options.messages;
  if (!Array.isArray(messages) || messages.length !== 1 || !object(messages[0]))
    return held;
  const message = messages[0];
  if (
    !id(message.id) ||
    message.role !== "user" ||
    !Array.isArray(message.parts) ||
    message.parts.length !== 1 ||
    !object(message.parts[0])
  )
    return held;
  const part = message.parts[0];
  if (
    part.type !== "text" ||
    typeof part.text !== "string" ||
    Object.keys(part).length !== 2
  )
    return held;

  return {
    kind: "marked",
    scope: {
      occurrenceId: marker.occurrenceId,
      launchToken: marker.launchToken,
      workflowRunId,
      ownerId: options.userId,
      automationId: options.automationId,
      automationRunId: options.automationRunId,
      sessionId: options.sessionId,
      chatId: options.chatId,
      userMessageId: message.id,
      modelId: options.overrideModelId,
      reasoningEffort: options.overrideReasoningEffort,
      parts: [{ type: "text", text: part.text }],
    },
  };
}
