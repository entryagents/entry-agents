import type { AgentModelSelection } from "@entry-agents/agent";
import { resolveGatewayProtocol } from "@entry-agents/agent/gateway-protocol";
import { isModelDisabled } from "@/lib/model-availability";
import {
  sanitizeReasoningEffort,
  toReasoningProviderOptions,
} from "@/lib/model-reasoning";
import { toSafeChatError } from "@/lib/chat/friendly-error";
import { selectLatestGatewayModelId, type AvailableModel } from "@/lib/models";

interface ResolveChatModelSelectionParams {
  selectedModelId: string | null | undefined;
  reasoningEffort?: string | null;
  missingModelLabel: string;
}

/**
 * Returns a model id that is live on the gateway RIGHT NOW, derived from
 * the gateway's own routed list (never a hardcoded fallback model).
 *
 * If no model is requested or the requested model is unavailable/disabled,
 * resolves automatically to the latest live model advertised by entry-gateway.
 * We only error when the gateway has zero live models.
 */
export async function resolveLiveModelId(
  requestedModelId: string | null | undefined,
): Promise<string | null> {
  if (requestedModelId && !(await isModelDisabled(requestedModelId))) {
    return requestedModelId;
  }

  const { fetchAvailableLanguageModels } =
    await import("@/lib/models-with-context");
  const live = await fetchAvailableLanguageModels().catch(() => []);
  return selectLatestGatewayModelId(live);
}

/**
 * Resolves a user's requested model into the concrete selection the agent
 * runtime should use. Unavailable or unset models resolve to the latest live
 * entry-gateway model (see resolveLiveModelId); only a fully-empty gateway
 * errors.
 */
export async function resolveChatModelSelection({
  selectedModelId,
  reasoningEffort,
  missingModelLabel,
}: ResolveChatModelSelectionParams): Promise<AgentModelSelection> {
  const resolvedModelId = await resolveLiveModelId(selectedModelId ?? null);

  if (!resolvedModelId) {
    throw toSafeChatError(
      `${missingModelLabel}: no AI models are reachable right now. Please try again in a moment.`,
    );
  }

  const { fetchAvailableLanguageModels } =
    await import("@/lib/models-with-context");
  const liveModels = await fetchAvailableLanguageModels().catch(() => []);
  return buildChatModelSelection(resolvedModelId, reasoningEffort, liveModels);
}

/** Re-admit a concrete model already used by an in-progress assistant turn.
 * Unlike a new request this must never resolve to another model: usage and
 * continuation metadata belong to the pinned model. */
export async function resolveExactChatModelSelection({
  modelId,
  reasoningEffort,
}: {
  modelId: string;
  reasoningEffort?: string | null;
}): Promise<AgentModelSelection | null> {
  const { fetchAvailableLanguageModels } =
    await import("@/lib/models-with-context");
  const [disabled, liveModels] = await Promise.all([
    isModelDisabled(modelId).catch(() => true),
    fetchAvailableLanguageModels().catch(() => []),
  ]);
  if (
    disabled ||
    liveModels.filter((model) => model.id === modelId).length !== 1
  )
    return null;
  return buildChatModelSelection(modelId, reasoningEffort, liveModels);
}

function buildChatModelSelection(
  resolvedModelId: string,
  reasoningEffort: string | null | undefined,
  liveModels: AvailableModel[],
): AgentModelSelection {
  const effort = sanitizeReasoningEffort(
    resolvedModelId,
    reasoningEffort,
    liveModels,
  );
  const liveModel = liveModels.find((model) => model.id === resolvedModelId);
  const protocol =
    liveModel?.protocols === undefined
      ? undefined
      : resolveGatewayProtocol(resolvedModelId, liveModel.protocols);
  const providerOptionsOverrides = toReasoningProviderOptions(
    effort,
    resolvedModelId,
    protocol,
  );

  return {
    id: resolvedModelId as AgentModelSelection["id"],
    ...(liveModel?.protocols !== undefined
      ? { gatewayProtocols: liveModel.protocols }
      : {}),
    ...(liveModel?.owned_by !== undefined
      ? { gatewayOwnedBy: liveModel.owned_by }
      : {}),
    ...(providerOptionsOverrides ? { providerOptionsOverrides } : {}),
  };
}
