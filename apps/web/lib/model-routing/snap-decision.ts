import {
  computeBilledCostUsd,
  parseQuotedModelCreditMultiplier,
} from "../billing/model-deals";

/**
 * Shadow classifier boundary for Auto. A decision model proposes task labels,
 * never an execution model, entitlement, price or reservation. No raw prompt,
 * account identifiers, ledger rows, exact balances or transcript leave Entry.
 * This module deliberately has no networking or env access.
 */
export const SNAP_DECISION_MODEL = "subq-snap-1.3";
export const TASK_FAMILIES = [
  "conversation",
  "coding",
  "review",
  "research",
  "creative",
  "other",
] as const;
export const COMPLEXITIES = ["routine", "complex", "uncertain"] as const;
export type TaskFamily = (typeof TASK_FAMILIES)[number];
export type TaskComplexity = (typeof COMPLEXITIES)[number];
export type DecisionLabels = { family: TaskFamily; complexity: TaskComplexity };
export type BalanceBand =
  | "empty"
  | "under_1"
  | "1_to_5"
  | "5_to_25"
  | "25_or_more"
  | "unknown";
export type RemainingPercent = 0 | 25 | 50 | 75 | 100 | null;

export function balanceBand(cents: number): BalanceBand {
  if (!Number.isFinite(cents) || cents < 0) return "unknown";
  if (cents === 0) return "empty";
  if (cents < 100) return "under_1";
  if (cents < 500) return "1_to_5";
  if (cents < 2500) return "5_to_25";
  return "25_or_more";
}

/** Round down to preserve only coarse headroom; null is not an unlimited grant. */
export function remainingPercent(
  used: number,
  limit: number,
): RemainingPercent {
  if (
    !Number.isFinite(used) ||
    used < 0 ||
    !Number.isFinite(limit) ||
    limit <= 0
  )
    return null;
  return (Math.floor(
    Math.max(0, Math.min(100, (1 - used / limit) * 100)) / 25,
  ) * 25) as RemainingPercent;
}

export type ShadowState = {
  version: 1;
  task: {
    length: "short" | "medium" | "long";
    hints: TaskFamily[];
  };
  budget: {
    balanceBand: BalanceBand;
    fiveHourRemainingPercent: RemainingPercent;
    weeklyRemainingPercent: RemainingPercent;
    cycleRemainingPercent: RemainingPercent;
  };
};

export function makeShadowState(params: {
  prompt: string;
  balanceCents: number;
  windows?: {
    fiveHour: readonly [number, number];
    weekly: readonly [number, number];
    cycle: readonly [number, number];
  } | null;
}): ShadowState {
  // Only finite predefined enums escape this boundary. Prompt injection,
  // credentials, names, repository paths and content are not serialized.
  const text = params.prompt.slice(0, 8192).toLowerCase();
  const hints: TaskFamily[] = [];
  if (
    /\b(code|implement|refactor|debug|test|typescript|python|function|build)\b/.test(
      text,
    )
  )
    hints.push("coding");
  if (/\b(review|audit|diff|pull request|regression)\b/.test(text))
    hints.push("review");
  if (/\b(research|compare|search|sources|analyze)\b/.test(text))
    hints.push("research");
  if (/\b(write|design|story|image|draft|video)\b/.test(text))
    hints.push("creative");
  if (!hints.length) hints.push("other");
  const windows = params.windows;
  return {
    version: 1,
    task: {
      length:
        params.prompt.length <= 180
          ? "short"
          : params.prompt.length <= 1500
            ? "medium"
            : "long",
      hints,
    },
    budget: {
      balanceBand: balanceBand(params.balanceCents),
      fiveHourRemainingPercent: windows
        ? remainingPercent(...windows.fiveHour)
        : null,
      weeklyRemainingPercent: windows
        ? remainingPercent(...windows.weekly)
        : null,
      cycleRemainingPercent: windows
        ? remainingPercent(...windows.cycle)
        : null,
    },
  };
}

/** Runtime admission remains off until durable dispatch/settlement and opt-in
 * are established. Explicit models and non-interactive contexts are excluded. */
export function canObserveDecision(params: {
  operatorEnabled: boolean;
  userOptedIn: boolean;
  alreadyAdmitted: boolean;
  modelId: string | null;
  interactive: boolean;
  dispatchReservationVerified: boolean;
}): boolean {
  return (
    params.operatorEnabled === true &&
    params.userOptedIn === true &&
    params.alreadyAdmitted === true &&
    params.modelId === "auto" &&
    params.interactive === true &&
    params.dispatchReservationVerified === true
  );
}

export interface CandidateEvidence {
  modelId: string;
  routeIdentity: string;
  revision: string;
  /** Current exact cost-policy fingerprint; never reuse a previous tariff. */
  tariffIdentity: string;
  eligible: boolean;
  family: TaskFamily;
  complexity: TaskComplexity;
  measuredAtMs: number;
  trials: number;
  verifiedSuccesses: number;
  /** Per-attempt full costs from comparable completed trials in USD micros.
   * Warm estimates include cache read/write; cold estimates do not assume hits. */
  coldProviderMicros: number;
  warmProviderMicros: number | null;
  coldUserMicros: number;
  warmUserMicros: number | null;
  /** Must match the full current cache identity, not a model alias. */
  cacheIdentity: string | null;
  /** Optional recent, comparable prefix reuse observations for this exact
   * route/revision/tariff/cache identity. Callers must supply independent,
   * non-duplicated observations, not pooled tokens. A hit means the measured
   * warm cost scenario was realized, not merely that some tokens were cached. */
  cacheReuse?: {
    measuredAtMs: number;
    comparableAttempts: number;
    verifiedWarmAttempts: number;
  };
}
/** Reuse pre-turn pacing result; null means no applicable window restriction
 * (including purchased-credit bypass), never unbounded shared balance. A
 * missing/invalid value cannot produce a new routing recommendation. */
export function sharedCreditBudgetMicros(
  balanceCents: number,
  windowBudgetCents: number | null,
): number | null {
  if (
    !Number.isSafeInteger(balanceCents) ||
    balanceCents < 0 ||
    (windowBudgetCents !== null && !Number.isSafeInteger(windowBudgetCents))
  )
    return null;
  const effectiveCents = Math.max(
    0,
    windowBudgetCents === null
      ? balanceCents
      : Math.min(balanceCents, windowBudgetCents),
  );
  const micros = effectiveCents * 10_000;
  return Number.isSafeInteger(micros) ? micros : null;
}

/** Current immutable per-turn tariff. Zero means sponsored/free for the user,
 * not zero provider cost. Round UP for a recommendation; actual ledger still
 * uses the existing debit/settlement path. */
export function quotedUserCostMicros(
  providerMicros: number,
  quote: string,
): number | null {
  if (!Number.isSafeInteger(providerMicros) || providerMicros < 0) return null;
  try {
    const divisor = parseQuotedModelCreditMultiplier(quote);
    const result = Math.ceil(computeBilledCostUsd(providerMicros, divisor));
    return Number.isSafeInteger(result) ? result : null;
  } catch {
    return null;
  }
}

export interface LiveEligibleModel {
  /** Server-resolved from getQuotedModelCreditMultiplier for exact model. */
  quotedCreditMultiplier: string;
  modelId: string;
  routeIdentity: string;
  revision: string;
  /** Current exact cost-policy fingerprint; never reuse a previous tariff. */
  tariffIdentity: string;
  eligible: boolean;
  cacheIdentity: string | null;
}

const MAX_EVIDENCE_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_TRIALS = 30;
const MIN_SUCCESS_LOWER_BOUND = 0.6;
const MAX_CACHE_EVIDENCE_AGE_MS = 60 * 60 * 1000;

// Wilson bounds express sampling uncertainty, not a cache hit guarantee.
// Matching route/revision/tariff/prefix identities alone prove compatibility,
// not warmth. No raw token-volume threshold establishes a warm cache.
function reuseBounds(e: CandidateEvidence, nowMs: number): [number, number] {
  const r = e.cacheReuse;
  if (
    !r ||
    !Number.isSafeInteger(r.measuredAtMs) ||
    r.measuredAtMs > nowMs ||
    nowMs - r.measuredAtMs > MAX_CACHE_EVIDENCE_AGE_MS ||
    !Number.isSafeInteger(r.comparableAttempts) ||
    r.comparableAttempts < MIN_TRIALS ||
    !Number.isSafeInteger(r.verifiedWarmAttempts) ||
    r.verifiedWarmAttempts < 0 ||
    r.verifiedWarmAttempts > r.comparableAttempts
  )
    return [0, 1];
  return [
    Math.max(
      0,
      successLowerBound(r.verifiedWarmAttempts, r.comparableAttempts),
    ),
    Math.min(
      1,
      1 -
        successLowerBound(
          r.comparableAttempts - r.verifiedWarmAttempts,
          r.comparableAttempts,
        ),
    ),
  ];
}

function costBounds(cold: number, warm: number, reuse: [number, number]) {
  const lower = Math.min(cold, warm);
  const upper = Math.max(cold, warm);
  // Preserve exact terminal cases, including a completely cold estimate.
  const estimate = (p: number) => {
    if (p === 0) return { min: cold, max: cold };
    if (p === 1) return { min: warm, max: warm };
    if (cold === warm) return { min: cold, max: cold };
    const cost = cold + p * (warm - cold);
    // Outward micro rounding with a small guard against floating arithmetic
    // near large safe-integer inputs. Clamp to the measured endpoint range.
    const guard = Math.max(1, Math.ceil(8 * Number.EPSILON * upper));
    return {
      min: Math.max(lower, Math.floor(cost - guard)),
      max: Math.min(upper, Math.ceil(cost + guard)),
    };
  };
  const a = estimate(reuse[0]);
  const b = estimate(reuse[1]);
  return { min: Math.min(a.min, b.min), max: Math.max(a.max, b.max) };
}

const validCost = (cost: unknown): cost is number =>
  typeof cost === "number" && Number.isSafeInteger(cost) && cost >= 0;

function successUpperBound(successes: number, trials: number): number {
  return Math.min(1, 1 - successLowerBound(trials - successes, trials));
}

function successLowerBound(successes: number, trials: number): number {
  const p = successes / trials;
  const z2 = 1.96 ** 2;
  return (
    (p +
      z2 / (2 * trials) -
      1.96 * Math.sqrt((p * (1 - p) + z2 / (4 * trials)) / trials)) /
    (1 + z2 / trials)
  );
}

/** Pure evidence-first ranking. No result is an authorization. Returning the
 * existing route means "insufficient evidence", not "permission granted". */
export function rankShadowCandidate(params: {
  baselineModelId: string | null;
  labels: DecisionLabels | null;
  liveModels: readonly LiveEligibleModel[];
  evidence: readonly CandidateEvidence[];
  userRemainingMicros: number;
  providerRemainingMicros: number;
  nowMs: number;
}): { modelId: string | null; reason: "baseline" | "evidence" } {
  const fallback = {
    modelId: params.baselineModelId,
    reason: "baseline" as const,
  };
  if (
    !params.labels ||
    params.labels.complexity === "uncertain" ||
    !Number.isSafeInteger(params.nowMs) ||
    !Number.isSafeInteger(params.userRemainingMicros) ||
    !Number.isSafeInteger(params.providerRemainingMicros) ||
    params.userRemainingMicros <= 0 ||
    params.providerRemainingMicros <= 0
  )
    return fallback;
  const scored: {
    modelId: string;
    lowerProviderCost: number;
    upperProviderCost: number;
    lowerBound: number;
  }[] = [];
  for (const live of params.liveModels) {
    if (
      live.eligible !== true ||
      !live.modelId ||
      !live.routeIdentity ||
      !live.revision ||
      !live.tariffIdentity ||
      params.liveModels.filter((m) => m.modelId === live.modelId).length !==
        1 ||
      params.liveModels.filter((m) => m.routeIdentity === live.routeIdentity)
        .length !== 1
    )
      continue;
    const profiles = params.evidence.filter(
      (e) =>
        e.modelId === live.modelId &&
        e.routeIdentity === live.routeIdentity &&
        e.revision === live.revision &&
        e.tariffIdentity === live.tariffIdentity &&
        e.eligible === true &&
        e.family === params.labels?.family &&
        e.complexity === params.labels?.complexity,
    );
    if (profiles.length !== 1) continue; // ambiguous or absent profile is not proof
    const e = profiles[0];
    if (
      !Number.isSafeInteger(e.measuredAtMs) ||
      e.measuredAtMs > params.nowMs ||
      params.nowMs - e.measuredAtMs > MAX_EVIDENCE_AGE_MS ||
      !Number.isSafeInteger(e.trials) ||
      e.trials < MIN_TRIALS ||
      !Number.isSafeInteger(e.verifiedSuccesses) ||
      e.verifiedSuccesses < 0 ||
      e.verifiedSuccesses > e.trials
    )
      continue;
    const lowerBound = successLowerBound(e.verifiedSuccesses, e.trials);
    const upperBound = successUpperBound(e.verifiedSuccesses, e.trials);
    if (
      !Number.isFinite(lowerBound) ||
      !Number.isFinite(upperBound) ||
      lowerBound < MIN_SUCCESS_LOWER_BOUND ||
      upperBound < lowerBound ||
      upperBound > 1
    )
      continue;
    if (!validCost(e.coldProviderMicros) || !validCost(e.coldUserMicros))
      continue;
    const matchingCacheIdentity =
      Boolean(live.cacheIdentity) && live.cacheIdentity === e.cacheIdentity;
    // Completely absent warm estimates permit a cold forecast. A partial
    // or malformed compatible profile is not evidence of a cheaper attempt:
    // e.g. known cache-write costs with unknown user-side metering.
    if (
      matchingCacheIdentity &&
      (e.warmProviderMicros !== null || e.warmUserMicros !== null) &&
      (!validCost(e.warmProviderMicros) || !validCost(e.warmUserMicros))
    )
      continue;
    const compatibleWarm =
      matchingCacheIdentity &&
      validCost(e.warmProviderMicros) &&
      validCost(e.warmUserMicros);
    const reuse = compatibleWarm
      ? reuseBounds(e, params.nowMs)
      : ([0, 0] as [number, number]);
    const warmProvider = compatibleWarm
      ? e.warmProviderMicros!
      : e.coldProviderMicros;
    const warmUser = compatibleWarm ? e.warmUserMicros! : e.coldUserMicros;
    const provider = costBounds(e.coldProviderMicros, warmProvider, reuse);
    // Budget checks do not spend expected cache savings: even recent warm
    // hits cannot guarantee the next attempt. This is still only ranking,
    // not a reservation or hard bound for an actual provider dispatch.
    const maximumProvider = Math.max(e.coldProviderMicros, warmProvider);
    const quotedUserCost = quotedUserCostMicros(
      maximumProvider,
      live.quotedCreditMultiplier,
    );
    if (quotedUserCost === null) continue;
    const conservativeUserCost = Math.max(
      e.coldUserMicros,
      warmUser,
      quotedUserCost,
    );
    if (
      Math.ceil(maximumProvider / lowerBound) >
        params.providerRemainingMicros ||
      Math.ceil(conservativeUserCost / lowerBound) > params.userRemainingMicros
    )
      continue;
    scored.push({
      modelId: live.modelId,
      // Best plausible efficiency uses the upper success bound, not the
      // pessimistic lower bound. Otherwise a less-tested baseline looks
      // artificially expensive, even when its observed per-attempt cost
      // is lower. Budget and pessimistic cost still use the lower bound.
      lowerProviderCost: Math.floor(provider.min / upperBound),
      upperProviderCost: Math.ceil(provider.max / lowerBound),
      lowerBound,
    });
  }
  // A switch needs comparable evidence for the baseline too. Do not blindly
  // substitute a cheap/unproven route just because another route has data.
  const baseline = scored.find((e) => e.modelId === params.baselineModelId);
  if (!baseline) return fallback;
  // Preserve task-specific reliability, rather than treating failures as cheap.
  const qualified = scored.filter(
    (e) => e.lowerBound >= baseline.lowerBound - 0.05,
  );
  // Only recommend a unique route that wins across the measured interval.
  // Keep a small numerical separation (not a statistical confidence claim)
  // so floating arithmetic at large amounts cannot decide a near-tie.
  // If plausible cache reuse or success probabilities change the winner,
  // keep the baseline. These marginal bounds are not a joint confidence
  // guarantee or a proof of the next request's cost.
  const robust = qualified.find(
    (a) =>
      a.modelId !== params.baselineModelId &&
      qualified.every(
        (b) =>
          a === b ||
          b.lowerProviderCost - a.upperProviderCost >
            8 *
              Number.EPSILON *
              Math.max(a.upperProviderCost, b.lowerProviderCost),
      ),
  );
  return robust ? { modelId: robust.modelId, reason: "evidence" } : fallback;
}

const FAMILY_CRITERIA = {
  conversation: "Conversation or explanation",
  coding: "Implementation, code repair or tests",
  review: "Review or audit",
  research: "Research or evidence gathering",
  creative: "Writing, visual or creative production",
  other: "Unknown or other task",
} satisfies Record<TaskFamily, string>;
const COMPLEXITY_CRITERIA = {
  routine: "Bounded and low ambiguity",
  complex: "Multiple dependencies or high ambiguity",
  uncertain: "Insufficient evidence",
} satisfies Record<TaskComplexity, string>;

/** A separate summary field must be explicitly approved as content, never set
 * by copying a production prompt. This is defense in depth, NOT proof of
 * anonymization: caller must review and redact before recording approval. */
export type ApprovedTaskSummary =
  | { source: "synthetic_fixture"; text: string }
  | { source: "user_reviewed"; text: string; localConsentReceipt: string };

export function approvedSummaryText(
  summary: ApprovedTaskSummary,
): string | null {
  if (
    summary.source !== "synthetic_fixture" &&
    (summary.source !== "user_reviewed" ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(summary.localConsentReceipt))
  )
    return null;
  if (typeof summary.text !== "string") return null;
  const text = summary.text.trim();
  if (!text || new TextEncoder().encode(text).byteLength > 2048) return null;
  // Reject suspicious strings instead of silently claiming to anonymize.
  if (
    Array.from(text).some((character) => {
      const code = character.charCodeAt(0);
      return (code < 32 && code !== 9 && code !== 10) || code === 127;
    }) ||
    /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|https?:\/\/|(?:^|\s)(?:\/|[A-Z]:\\)[\w.-]|\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:\+?\d[\s()-]*){10,}|\b(?:bearer|password|api[_ -]?key|access[_ -]?token|client[_ -]?secret)\s*[:=]|\b(?:sk[_-]|gh[opusr]_|dtn_|AKIA)[A-Za-z0-9_-]+|[A-Za-z0-9_-]{32,}|-----BEGIN/i.test(
      text,
    )
  )
    return null;
  return text;
}

export function buildSnapRequest(
  state: ShadowState,
  approvedSummary?: ApprovedTaskSummary,
) {
  const summaryText = approvedSummary
    ? approvedSummaryText(approvedSummary)
    : null;
  if (approvedSummary && summaryText === null)
    throw new Error("decision_summary_not_approved");
  // Reconstruct fixed fields instead of spreading untrusted objects.
  const validPercent = (p: unknown) =>
    p === 0 || p === 25 || p === 50 || p === 75 || p === 100 ? p : null;
  const safeState: ShadowState = {
    version: 1,
    task: {
      length:
        state.task.length === "short" ||
        state.task.length === "medium" ||
        state.task.length === "long"
          ? state.task.length
          : "long",
      hints: TASK_FAMILIES.filter((f) => state.task.hints.includes(f)),
    },
    budget: {
      balanceBand: [
        "empty",
        "under_1",
        "1_to_5",
        "5_to_25",
        "25_or_more",
      ].includes(state.budget.balanceBand)
        ? state.budget.balanceBand
        : "unknown",
      fiveHourRemainingPercent: validPercent(
        state.budget.fiveHourRemainingPercent,
      ),
      weeklyRemainingPercent: validPercent(state.budget.weeklyRemainingPercent),
      cycleRemainingPercent: validPercent(state.budget.cycleRemainingPercent),
    },
  };
  return {
    model: SNAP_DECISION_MODEL,
    store: false as const,
    max_cost_usd: 0.016,
    state: JSON.stringify({
      ...safeState,
      ...(summaryText ? { taskSummary: summaryText } : {}),
    }),
    questions: {
      family: {
        type: "choice" as const,
        instructions:
          "Classify required task capability only. Budget is not evidence that a task needs fewer capabilities.",
        criteria: FAMILY_CRITERIA,
      },
      complexity: {
        type: "choice" as const,
        instructions:
          "Classify required complexity; select uncertain if evidence is insufficient. Never downgrade required complexity based on budget.",
        criteria: COMPLEXITY_CRITERIA,
      },
    },
  };
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return (
    Object.keys(value).length === keys.length &&
    keys.every((k) => Object.hasOwn(value, k))
  );
}
function probability(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
  );
}
function readChoice<T extends string>(
  value: unknown,
  options: readonly T[],
): T | null {
  const answer = objectRecord(value);
  if (
    !answer ||
    !exactKeys(answer, ["type", "choice", "probabilities", "confidence"]) ||
    answer.type !== "choice" ||
    !options.includes(answer.choice as T) ||
    !probability(answer.confidence) ||
    answer.confidence < 0.7
  )
    return null;
  const probs = objectRecord(answer.probabilities);
  if (
    !probs ||
    !exactKeys(probs, options) ||
    !options.every((k) => probability(probs[k]))
  )
    return null;
  const selected = probs[answer.choice as T] as number;
  if (
    // Snap supplies a calibrated confidence separately from its distribution.
    // Both must support the choice, but they need not be numerically equal.
    selected < 0.7 ||
    Math.abs(options.reduce((sum, k) => sum + (probs[k] as number), 0) - 1) >
      0.011 ||
    options.some((k) => (probs[k] as number) > selected)
  )
    return null;
  return answer.choice as T;
}

/** Fail closed on unrecognized, uncertain or unmetered responses. This validates
 * a trusted Gateway's receipt shape, not its reservation or debit correctness. */
export function parseSnapResponse(
  value: unknown,
  acceptUncertain = false,
): DecisionLabels | null {
  const body = objectRecord(value);
  if (!body || body.model !== SNAP_DECISION_MODEL) return null;
  const answers = objectRecord(body.answers);
  const usage = objectRecord(body.usage);
  const receipt = objectRecord(body.gateway);
  if (
    !answers ||
    !exactKeys(answers, ["family", "complexity"]) ||
    !usage ||
    !Number.isSafeInteger(usage.input_tokens) ||
    (usage.input_tokens as number) <= 0 ||
    (usage.input_tokens as number) > 393_216 ||
    usage.output_tokens !== 0 ||
    !receipt ||
    typeof receipt.request_id !== "string" ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(receipt.request_id) ||
    receipt.cost_basis !== "known_input_tokens" ||
    typeof receipt.estimated_cost_usd !== "number" ||
    !Number.isFinite(receipt.estimated_cost_usd) ||
    receipt.estimated_cost_usd <= 0 ||
    receipt.estimated_cost_usd > 0.016
  )
    return null;
  const family = readChoice(answers.family, TASK_FAMILIES);
  const complexity = readChoice(answers.complexity, COMPLEXITIES);
  return family && complexity && (acceptUncertain || complexity !== "uncertain")
    ? { family, complexity }
    : null;
}

/** One attempt, bounded even when a transport ignores AbortSignal. The caller
 * must obtain the durable reservation before invoking this function. Transport
 * is injected so neither a secret nor a production endpoint is read here. */
export async function observeSnapDecision(params: {
  admission: Parameters<typeof canObserveDecision>[0];
  state: ShadowState;
  approvedSummary?: ApprovedTaskSummary;
  operationId: string;
  send: (
    request: ReturnType<typeof buildSnapRequest>,
    operationId: string,
    signal: AbortSignal,
  ) => Promise<unknown>;
  timeoutMs?: number;
}): Promise<DecisionLabels | null> {
  if (
    !canObserveDecision(params.admission) ||
    (params.approvedSummary &&
      params.approvedSummary.source !== "user_reviewed") ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(params.operationId)
  )
    return null;
  const timeoutMs = params.timeoutMs ?? 2_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_000)
    return null;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Promise.resolve()
        .then(() =>
          params.send(
            buildSnapRequest(params.state, params.approvedSummary),
            params.operationId,
            controller.signal,
          ),
        )
        .then((value) => parseSnapResponse(value))
        .catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(null);
        }, timeoutMs);
      }),
    ]);
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
