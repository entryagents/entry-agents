import {
  validateCacheWriteDetails,
  type CacheWriteDetails,
  type CacheWriteLifetime,
} from "@entry-agents/agent/cache-write-lifetimes";
// Changed 2026-08-17: deepseek-v4-flash was left as a "TEMP" default from
// an old 2026-08-11 ling-3.0-flash-free outage, then got admin-disabled
// itself on 2026-08-17 -- meaning any request that fell through to this
// default was guaranteed to fail. Switched to gpt-5.6-luna at the time
// since it's the free-tier model (see FREE_PLAN_MODEL_ID in
// lib/billing/plans.ts) and therefore always enabled by definition.
//
// Changed AGAIN 2026-08-29: gpt-5.6-luna's upstream FreeModel pool has now
// gone down multiple separate times (2026-08-21, 2026-08-26, 2026-08-29),
// each lasting hours. Every brand-new chat/session previously started on
// this default (both here and via the matching DB column defaults on
// chats.model_id / user_preferences.default_model_id -- see migration
// 0054), which meant every new chat silently rode straight into whichever
// outage was active, with no explicit model choice by the user at all.
// Switched to gpt-5.6-sol: same provider/pricing tier as Luna, but its own
// pool has stayed up through every one of Luna's outages so far (confirmed
// live each time -- see docs/agents/lessons-learned.md). This is STILL
// only the INITIAL selection when no model has been chosen yet -- if a
// model a user actually picked turns out to be disabled,
// resolveChatModelSelection throws a clear error instead of silently
// substituting this (or any other) default. See that file's docstring for
// why silent substitution was removed entirely.
//
// NOTE: this does NOT change the Free plan's own model restriction --
// FREE_PLAN_MODEL_ID in lib/billing/plans.ts is still gpt-5.6-luna by
// deliberate business design (it's Entry's only $0-cost model), so a
// genuine Free-tier user's chat is still pinned to Luna specifically by
// the billing gate in app/workflows/chat.ts, independent of this default.
// If Luna is down, Free-tier users are still affected by design -- only
// paid/admin users (whose new chats no longer default to Luna) are fixed
// by this change.
// Changed AGAIN 2026-09-25: gpt-5.6-sol was removed from the gateway
// entirely more than a month before this date. GET /api/models now returns
// exactly three ids -- step-5-preview, qwen3.8-flash:free and
// mimo-v2.6-flash:free -- so every path that fell through to this default
// (new chats, checks/fix, commit messages, auto-commit, PR bodies, git
// helpers) was guaranteed to 404 with "No openai-chat route is configured
// for gpt-5.6-sol", and the assistant message badge kept rendering
// `gpt-5.6-sol` for turns that never used it. Switched to step-5-preview,
// which is live on the gateway and is the model the account actually
// selects. This is STILL only the INITIAL selection when no model has been
// chosen yet -- if a model a user actually picked turns out to be disabled,
// resolveChatModelSelection throws a clear error instead of silently
// substituting this (or any other) default.
//
// NOTE: this does NOT change the Free plan's own model restriction --
// FREE_PLAN_MODEL_ID in lib/billing/plans.ts is qwen3.8-flash:free by
// deliberate business design (it's Entry's only $0-cost model) and matches
// the gateway's own freePlanModelId.
export const DEFAULT_CONTEXT_LIMIT = 200_000;
const TOKENS_PER_MILLION = 1_000_000;

/**
 * True for Google models (gemini-*, gemma-*) routed through the gateway's
 * native Gemini passthrough via @ai-sdk/google -- see the identically-
 * named isGeminiModelId in packages/agent/models.ts for the full
 * rationale (thinking-tag leak through the OpenAI-compat shim).
 *
 * Deliberately duplicated here instead of importing the one in
 * packages/agent/models.ts: this file (apps/web/lib/models.ts) has zero
 * imports and is safe to pull into Client Component bundles (e.g. the
 * model picker). @entry-agents/agent's barrel index.ts re-exports
 * open-agent.ts -> tools/task.ts -> packages/sandbox, which requires
 * Node-only built-ins (stream/promises) that Next's Client Component SSR
 * webpack config can't resolve -- any *value* import from
 * "@entry-agents/agent" (not just a `import type`) drags that whole graph
 * into any client-reachable bundle and breaks the build. Confirmed
 * 2026-08-13: this exact failure when apps/web/lib/model-reasoning.ts
 * (imported by the Client Component session-chat-content.tsx) switched
 * from a type-only import of that package to importing this function as
 * a value.
 */
export function isGeminiModelId(modelId: string): boolean {
  return modelId.startsWith("gemini-") || modelId.startsWith("gemma-");
}

/**
 * True for Claude models (claude-*) -- all routed through FreeModel's
 * cc.freemodel.dev Anthropic Messages passthrough as of 2026-08-16, when
 * the old "woino" direct-Anthropic-reseller provider (claude-sonnet-4.5,
 * claude-haiku-4.5) was removed in favor of FreeModel's full, working
 * Claude line (opus-5, opus-4-6/4-7/4-8, sonnet-4-6/5, haiku-4-5). See the
 * identically-named isClaudeModelId in packages/agent/models.ts for the
 * native-Anthropic-client rationale. Duplicated here for the same
 * client-bundle-safety reason as isGeminiModelId above (this file has
 * zero imports and is safe in Client Component bundles like the model
 * picker and the reasoning-effort selector).
 */
export function isClaudeModelId(modelId: string): boolean {
  return modelId.includes("claude");
}

export interface GatewayReasoningEffortLevel {
  value: string;
  label: string;
}

export interface GatewayAvailableModel {
  id: string;
  name: string;
  description?: string | null;
  modelType?: string | null;
  /** Capabilities advertised to plugins and model-aware clients. */
  capabilities?: string[];
  /** Actual transport protocols and provider label advertised by the gateway. */
  protocols?: string[];
  owned_by?: string;
  image_sizes?: string[];
  image_default_size?: string;
  image_quality?: string;
  image_qualities?: unknown;
  image_tariffs?: unknown;
  image_default_quality?: unknown;
  image_quote_version?: unknown;
  /** Reasoning effort levels advertised by the gateway for this model. */
  reasoningEffortLevels?: GatewayReasoningEffortLevel[];
  /** Default reasoning effort advertised by the gateway for this model. */
  defaultReasoningEffort?: string;
  /** Explicit boolean from gateway indicating whether reasoning effort is supported. */
  supportsReasoningEffort?: boolean;
  /** Unix timestamp (seconds or ms) advertised by the gateway for model creation/release. */
  created?: number;
  /** ISO timestamp advertised by the gateway for model release date. */
  releasedAt?: string;
  /** Explicit flag from the gateway marking this as the latest model. */
  isLatest?: boolean;
  /** Explicit flag from the gateway marking this as the default model. */
  isDefault?: boolean;
}

export interface LatestGatewayModelCandidate {
  id: string;
  created?: number;
  releasedAt?: string;
  isLatest?: boolean;
  isDefault?: boolean;
}

function getModelReleaseTimestampMs(
  model: LatestGatewayModelCandidate,
): number {
  if (model.releasedAt) {
    const parsed = Date.parse(model.releasedAt);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  if (
    typeof model.created === "number" &&
    Number.isFinite(model.created) &&
    model.created > 0
  ) {
    return model.created > 1e12 ? model.created : model.created * 1000;
  }
  return 0;
}

/**
 * Selects the latest live model advertised by entry-gateway without any
 * hardcoded fallback ID.
 *
 * Precedence:
 * 1. Explicitly flagged `isLatest` models (newest timestamp first, array order tie-break)
 * 2. Model with the newest `releasedAt` / `created` timestamp (only when timestamps differ)
 * 3. Explicitly flagged `isDefault` model
 * 4. First model in gateway response order
 */
export function selectLatestGatewayModel<T extends LatestGatewayModelCandidate>(
  models: readonly T[],
): T | null {
  if (models.length === 0) {
    return null;
  }

  const latestTagged = models.filter((model) => model.isLatest === true);
  if (latestTagged.length > 0) {
    let best = latestTagged[0]!;
    let bestTs = getModelReleaseTimestampMs(best);
    for (let i = 1; i < latestTagged.length; i += 1) {
      const candidate = latestTagged[i]!;
      const ts = getModelReleaseTimestampMs(candidate);
      if (ts > bestTs) {
        best = candidate;
        bestTs = ts;
      }
    }
    return best;
  }

  let newest = models[0]!;
  let newestTs = getModelReleaseTimestampMs(newest);
  let hasDistinctTimestamps = false;
  for (let i = 1; i < models.length; i += 1) {
    const candidate = models[i]!;
    const ts = getModelReleaseTimestampMs(candidate);
    if (ts !== newestTs && (ts > 0 || newestTs > 0)) {
      hasDistinctTimestamps = true;
    }
    if (ts > newestTs) {
      newest = candidate;
      newestTs = ts;
    }
  }
  if (hasDistinctTimestamps && newestTs > 0) {
    return newest;
  }

  return models.find((model) => model.isDefault === true) ?? models[0] ?? null;
}

export function selectLatestGatewayModelId(
  models: readonly LatestGatewayModelCandidate[],
): string | null {
  return selectLatestGatewayModel(models)?.id ?? null;
}

export interface AvailableModelCostTier {
  input?: number;
  output?: number;
  cache_read?: number;
  /**
   * Price per 1M tokens written to the prompt cache. Only a handful of
   * providers (Anthropic-style caching, some Zen models) charge a premium
   * for cache writes -- when unset, cache-write tokens are billed at the
   * base `input` rate (i.e. no special surcharge), matching how those
   * providers actually price an uncached write.
   */
  cache_write?: number;
  cache_write_5m?: number;
  cache_write_1h?: number;
  cache_write_30m?: number;
  cache_write_12h?: number;
}

export interface AvailableModelCost extends AvailableModelCostTier {
  /** Fixed USD retail tariff per successful image, never a token rate. */
  image?: number;
  context_over_200k?: AvailableModelCostTier;
  // Generic tiered-context keys, e.g. `context_over_272k` for
  // gpt-5.6-sol/terra/luna (their real threshold, per opencode.ai/docs/zen,
  // is 272K not 200K -- see resolveCostTier's fix below for why the
  // hardcoded `context_over_200k` field above was never enough on its
  // own). Declared as an index signature rather than adding named fields
  // per threshold since any future model can introduce its own cutoff
  // with zero type changes needed here.
  [key: `context_over_${number}k`]: AvailableModelCostTier | undefined;
}

export type AvailableModel = GatewayAvailableModel & {
  context_window?: number;
  max_output_tokens?: number;
  compaction_threshold?: number;
  cost?: AvailableModelCost;
};

export function getModelDisplayName(model: AvailableModel): string {
  const raw = model.name ?? model.id;
  // Cosmetic only: several Opencode Zen model ids carry a literal "-free"
  // suffix (mimo-v2.5-free, ling-3.0-flash-free, ...) baked into the id
  // itself for gateway routing purposes. The id must stay untouched
  // (routing, cost lookup, and the gateway config all key off it), but
  // showing "-free" in the picker reads as a stray leftover rather than
  // useful info, so strip it from the *displayed* label only.
  return raw.replace(/-free$/i, "");
}

export function getModelContextLimit(
  modelId: string,
  models: AvailableModel[],
): number | undefined {
  const directMatch = models.find((model) => model.id === modelId);
  if (
    typeof directMatch?.context_window !== "number" ||
    directMatch.context_window <= 0
  ) {
    return undefined;
  }

  return directMatch.context_window;
}

// Matches cost-object keys like "context_over_200k" or "context_over_272k".
// FIXED 2026-08-19: this used to only ever check the single hardcoded
// `context_over_200k` field (built for grok-4.5's threshold), so any
// model with a *different* cutoff -- gpt-5.6-sol/terra/luna's is 272K,
// per opencode.ai/docs/zen's own pricing table -- silently never got its
// tiered rate applied at all, always billing (and displaying) the base
// rate regardless of how large the request's context actually was.
// entry-gateway's own tieredCost() in server.js already generalized this
// exact same convention on 2026-08-18 (see that file's
// CONTEXT_TIER_KEY_RE) -- this mirrors that fix on the app side, which
// has its own independent copy of tier-resolution for the real debit
// (chat-post-finish.ts) and every usage-display surface (admin pages,
// profile page), all funneling through this one function.
const CONTEXT_TIER_KEY_RE = /^context_over_(\d+)k$/i;

function resolveCostTier(
  usage: { inputTokens: number },
  cost: AvailableModelCost | undefined,
): AvailableModelCostTier | undefined {
  if (!cost) {
    return undefined;
  }

  let winningThresholdTokens = -1;
  let winningTier: AvailableModelCostTier | undefined;
  for (const key of Object.keys(cost)) {
    const match = CONTEXT_TIER_KEY_RE.exec(key);
    if (!match) {
      continue;
    }
    const tier = (cost as Record<string, AvailableModelCostTier | undefined>)[
      key
    ];
    if (
      !tier ||
      !Object.values(tier).some(
        (value) =>
          typeof value === "number" && Number.isFinite(value) && value >= 0,
      )
    ) {
      continue;
    }
    const thresholdTokens = Number(match[1]) * 1000;
    if (
      usage.inputTokens > thresholdTokens &&
      thresholdTokens > winningThresholdTokens
    ) {
      winningThresholdTokens = thresholdTokens;
      winningTier = tier;
    }
  }

  if (!winningTier) {
    return cost;
  }

  return {
    input: winningTier.input ?? cost.input,
    output: winningTier.output ?? cost.output,
    cache_read: winningTier.cache_read ?? cost.cache_read,
    cache_write: winningTier.cache_write ?? cost.cache_write,
    cache_write_5m: winningTier.cache_write_5m ?? cost.cache_write_5m,
    cache_write_1h: winningTier.cache_write_1h ?? cost.cache_write_1h,
    cache_write_30m: winningTier.cache_write_30m ?? cost.cache_write_30m,
    cache_write_12h: winningTier.cache_write_12h ?? cost.cache_write_12h,
  };
}

export function estimateModelUsageCost(
  usage: {
    inputTokens: number;
    cachedInputTokens: number;
    /**
     * Tokens newly written to the prompt cache this step (e.g. Anthropic's
     * `cache_creation_input_tokens`). Optional -- most providers/models
     * don't report or charge for this separately.
     */
    cacheWriteInputTokens?: number;
    cacheWriteDetails?: CacheWriteDetails;
    outputTokens: number;
  },
  cost: AvailableModelCost | undefined,
): number | undefined {
  const costTier = resolveCostTier(usage, cost);
  const inputPrice = costTier?.input;
  const outputPrice = costTier?.output;
  if (typeof inputPrice !== "number" || typeof outputPrice !== "number") {
    return undefined;
  }

  const cacheWriteInputTokens = Math.max(0, usage.cacheWriteInputTokens ?? 0);
  const cachedInputTokens = Math.max(0, usage.cachedInputTokens);
  // inputTokens is the *total* prompt size, which already includes both
  // the cache-read and cache-write portions -- subtract both so the
  // remaining "uncached" bucket isn't double-billed at the full rate.
  const uncachedInputTokens = Math.max(
    0,
    usage.inputTokens - cachedInputTokens - cacheWriteInputTokens,
  );
  const cacheReadPrice = costTier?.cache_read ?? inputPrice;
  const cacheWritePrice = costTier?.cache_write ?? inputPrice;
  const details =
    cachedInputTokens + cacheWriteInputTokens <= usage.inputTokens
      ? validateCacheWriteDetails(
          usage.cacheWriteDetails,
          cacheWriteInputTokens,
        )
      : undefined;
  // No lifetime inference or native-provider multiplier: only actual
  // catalog rates are used; missing/unsupported buckets keep the flat rate.
  const cacheWriteCost = details
    ? Object.entries(details).reduce((sum, [lifetime, tokens]) => {
        const rate =
          costTier?.[`cache_write_${lifetime as CacheWriteLifetime}`];
        return (
          sum +
          tokens *
            (typeof rate === "number" && Number.isFinite(rate) && rate >= 0
              ? rate
              : cacheWritePrice)
        );
      }, 0)
    : cacheWriteInputTokens * cacheWritePrice;

  return (
    (uncachedInputTokens * inputPrice) / TOKENS_PER_MILLION +
    (cachedInputTokens * cacheReadPrice) / TOKENS_PER_MILLION +
    cacheWriteCost / TOKENS_PER_MILLION +
    (Math.max(0, usage.outputTokens) * outputPrice) / TOKENS_PER_MILLION
  );
}
