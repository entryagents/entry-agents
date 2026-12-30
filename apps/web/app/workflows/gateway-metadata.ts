import type { ProviderMetadata } from "ai";
import { extractCacheWriteDetails } from "@entry-agents/agent/cache-write-lifetimes";
import { estimateModelUsageCost, type AvailableModelCost } from "@/lib/models";

/**
 * Shape of the (legacy) Vercel AI Gateway entry in `providerMetadata`.
 * Kept only for backward compatibility -- our current shared provider is
 * Entry's own entry-gateway (managed gateway on Vercel), which does not emit
 * this shape. Real cost accounting now comes from `estimateStepCost`
 * below, using the static per-model pricing table fetched live from
 * entry-gateway's /v1/models.
 */
export interface GatewayProviderMetadata {
  gateway: {
    cost?: string;
    marketCost?: string;
    inferenceCost?: string;
    inputInferenceCost?: string;
    outputInferenceCost?: string;
    generationId?: string;
  };
}

function hasGatewayShape(
  metadata: ProviderMetadata | undefined,
): metadata is ProviderMetadata & GatewayProviderMetadata {
  if (!metadata) {
    return false;
  }
  const gateway = (metadata as Record<string, unknown>).gateway;
  return typeof gateway === "object" && gateway !== null;
}

/**
 * Extract the gateway-reported cost for a single step (legacy Vercel AI
 * Gateway shape only). Returns `undefined` for any other provider,
 * including our current shared provider -- that's expected, and
 * `estimateStepCost` below is what actually prices real requests now.
 */
export function extractGatewayCost(
  providerMetadata: ProviderMetadata | undefined,
): number | undefined {
  if (!hasGatewayShape(providerMetadata)) {
    return undefined;
  }
  const rawCost = providerMetadata.gateway.cost;
  if (typeof rawCost !== "string") {
    return undefined;
  }
  const cost = Number.parseFloat(rawCost);
  return Number.isFinite(cost) ? cost : undefined;
}

export interface CatalogCostEntry {
  id: string;
  cost?: AvailableModelCost;
}

/**
 * Cost estimate for a single step computed strictly from the live
 * per-model pricing table fetched from entry-gateway's /v1/models plus
 * the step's real token usage. No hardcoded fallback pricing is used.
 */
export function estimateStepCost(
  providerMetadata: ProviderMetadata | undefined,
  modelId: string,
  usage:
    | {
        inputTokens?: number;
        raw?: unknown;
        outputTokens?: number;
        inputTokenDetails?: {
          cacheReadTokens?: number;
          cacheWriteTokens?: number;
        };
        /**
         * @deprecated Use inputTokenDetails.cacheReadTokens instead --
         * kept only as a fallback for usage objects that predate the
         * inputTokenDetails split (some provider adapters/tests still
         * only populate this one).
         */
        cachedInputTokens?: number;
      }
    | undefined,
  catalog: CatalogCostEntry[],
): number | undefined {
  const validTokens = (tokens: number | undefined) =>
    tokens === undefined || (Number.isSafeInteger(tokens) && tokens >= 0);
  if (
    !usage ||
    (usage.inputTokens === undefined && usage.outputTokens === undefined) ||
    !validTokens(usage.inputTokens) ||
    !validTokens(usage.outputTokens)
  ) {
    return undefined;
  }

  const bareModelId = modelId.includes("/")
    ? modelId.slice(modelId.indexOf("/") + 1)
    : modelId;
  const model = catalog.find((m) => m.id === modelId || m.id === bareModelId);
  if (!model?.cost) {
    return undefined;
  }
  // An invalid configured token rate is not a free model or a verified
  // lower bound. Reject invalid base/context-tier rates before arithmetic.
  const validRates = (rates: object) =>
    Object.entries(rates).every(
      ([key, value]) =>
        !/^(input|output|cache_read|cache_write(?:_5m|_1h|_30m|_12h)?)$/.test(
          key,
        ) ||
        value === undefined ||
        (typeof value === "number" && Number.isFinite(value) && value >= 0),
    );
  if (
    !validRates(model.cost) ||
    Object.entries(model.cost).some(
      ([key, value]) =>
        /^context_over_\d+k$/i.test(key) &&
        value !== undefined &&
        (!value || typeof value !== "object" || !validRates(value)),
    )
  )
    return undefined;

  const cachedInputTokens =
    usage.inputTokenDetails?.cacheReadTokens ?? usage.cachedInputTokens ?? 0;
  const cacheWriteInputTokens = usage.inputTokenDetails?.cacheWriteTokens ?? 0;

  if (!validTokens(cachedInputTokens) || !validTokens(cacheWriteInputTokens))
    return undefined;

  // A single missing total retains the existing known-token lower bound;
  // both missing totals never manufacture a reported zero.
  const estimate = estimateModelUsageCost(
    {
      inputTokens: usage.inputTokens ?? 0,
      cachedInputTokens,
      cacheWriteInputTokens,
      cacheWriteDetails: extractCacheWriteDetails(
        usage,
        providerMetadata,
        cacheWriteInputTokens,
      ),
      outputTokens: usage.outputTokens ?? 0,
    },
    model.cost,
  );
  return typeof estimate === "number" &&
    Number.isFinite(estimate) &&
    estimate >= 0
    ? estimate
    : undefined;
}
