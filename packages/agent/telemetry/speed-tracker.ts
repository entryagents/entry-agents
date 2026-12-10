/**
 * Pure, monotonic-clock LLM speed & TTFT telemetry tracker.
 *
 * Separates prefill/TTFT latency and tool execution wait time from pure LLM
 * token decode speed so multi-step tool-calling turns report true model decode
 * throughput (`tok/s`) and exact Time To First Token (`ttftMs`).
 */

const VISIBLE_OUTPUT_DELTA_TYPES = new Set([
  "text-delta",
  "tool-input-delta",
  "tool-call-delta",
]);

const MODEL_OUTPUT_DELTA_TYPES = new Set([
  ...VISIBLE_OUTPUT_DELTA_TYPES,
  "reasoning-delta",
]);

const DELTA_TEXT_KEYS = [
  "text",
  "delta",
  "textDelta",
  "inputTextDelta",
  "argsTextDelta",
] as const;

const CHARS_PER_TOKEN_ESTIMATE = 3.5;
const MIN_RELIABLE_CHUNKS = 6;
const MIN_RELIABLE_DECODE_MS = 100;
const MIN_POST_FIRST_TOKENS = 20;
const MAX_TOKENS_PER_CHUNK = 12;

export interface StepTimingResult {
  ttftMs: number | null;
  decodeMs: number | null;
  decodeTokPerSec: number | null;
  /** Post-first-chunk tokens counted toward reliable decode throughput (0 when burst-guarded). */
  decodeTokens: number;
  /** True when billed reasoningTokens were generated server-side without verbatim streaming. */
  includesHiddenReasoning: boolean;
}

export interface TurnSpeedSummary {
  firstStepTtftMs: number | null;
  avgTtftMs: number | null;
  totalTtftMs: number | null;
  totalDecodeMs: number | null;
  decodeTokPerSec: number | null;
}

export interface StepSpeedInput {
  ttftMs?: number | null;
  decodeMs?: number | null;
  tps?: number | null;
  decodeTokens?: number | null;
  includesHiddenReasoning?: boolean;
}

function extractModelDelta(
  chunk: unknown,
): { kind: "reasoning" | "visible"; text: string } | null {
  if (!chunk || typeof chunk !== "object") {
    return null;
  }

  const record = chunk as Record<string, unknown>;
  const type = record.type;
  if (typeof type !== "string" || !MODEL_OUTPUT_DELTA_TYPES.has(type)) {
    return null;
  }

  for (const key of DELTA_TEXT_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) {
      return {
        kind: type === "reasoning-delta" ? "reasoning" : "visible",
        text: value,
      };
    }
  }

  return null;
}

/**
 * Extracts non-empty model output delta text from an AI SDK stream chunk.
 *
 * Captures `text-delta`, `reasoning-delta`, `tool-input-delta`, and
 * `tool-call-delta`, while strictly ignoring empty keepalives, handshake
 * frames (`content: ""`), `start`, `start-step`, `text-start`,
 * `reasoning-start`, and tool execution results so TTFT is never triggered
 * prematurely and `stepLastChunkAt` freezes the moment LLM output ends.
 */
export function extractModelDeltaText(chunk: unknown): string | null {
  return extractModelDelta(chunk)?.text ?? null;
}

/**
 * Formats a TTFT duration in milliseconds for compact Usage UI display:
 * - `< 1000ms` -> `420ms`
 * - `1000–9999ms` -> `2.35s`
 * - `>= 10000ms` -> `12.4s`
 * - `null` / `undefined` / `NaN` / negative -> `—`
 */
export function formatTtft(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    return "—";
  }
  const rounded = Math.round(ms);
  if (rounded < 1000) {
    return `${rounded}ms`;
  }
  if (rounded < 10_000) {
    return `${(rounded / 1000).toFixed(2)}s`;
  }
  return `${(rounded / 1000).toFixed(1)}s`;
}

export interface TurnSpeedTrackerOptions {
  /** Monotonic clock returning milliseconds (defaults to `performance.now()`). */
  now?: () => number;
}

export class TurnSpeedTracker {
  private readonly now: () => number;

  private stepReqAt: number | null = null;
  private stepFirstChunkAt: number | null = null;
  private stepLastChunkAt: number | null = null;
  private stepFirstChunkChars = 0;
  private stepTotalChunks = 0;

  private stepFirstVisibleAt: number | null = null;
  private stepLastVisibleAt: number | null = null;
  private stepFirstVisibleChars = 0;
  private stepVisibleChunks = 0;

  private stepReasoningChunks = 0;
  private stepReasoningChars = 0;

  private firstStepTtftMs: number | null = null;
  private totalTtftMs = 0;
  private ttftStepCount = 0;
  private totalDecodeMs = 0;
  private totalDecodeTokens = 0;

  constructor(options?: TurnSpeedTrackerOptions) {
    this.now = options?.now ?? (() => performance.now());
  }

  private resetStepCursors(): void {
    this.stepReqAt = null;
    this.stepFirstChunkAt = null;
    this.stepLastChunkAt = null;
    this.stepFirstChunkChars = 0;
    this.stepTotalChunks = 0;
    this.stepFirstVisibleAt = null;
    this.stepLastVisibleAt = null;
    this.stepFirstVisibleChars = 0;
    this.stepVisibleChunks = 0;
    this.stepReasoningChunks = 0;
    this.stepReasoningChars = 0;
  }

  /**
   * Call immediately before each LLM request (`prepareStep`, retry loop, or
   * `onLanguageModelCallStart`). Resets all per-step cursors so retries never
   * carry stale timestamps from failed attempts.
   */
  markModelCallStart(): void {
    this.resetStepCursors();
    this.stepReqAt = this.now();
  }

  /**
   * Feed every raw stream chunk from `streamText` / `ToolLoopAgent.stream`.
   * Tracks overall cursors and visible-only (`text-delta`, `tool-input-delta`,
   * `tool-call-delta`) cursors separately so hidden-reasoning models do not
   * inflate decode speed, and tool execution never extends the decode window.
   */
  onStreamChunk(chunk: unknown): void {
    const delta = extractModelDelta(chunk);
    if (!delta) {
      return;
    }

    const ts = this.now();
    if (this.stepFirstChunkAt === null) {
      this.stepFirstChunkAt = ts;
      this.stepFirstChunkChars = delta.text.length;
    }
    this.stepLastChunkAt = ts;
    this.stepTotalChunks += 1;

    if (delta.kind === "reasoning") {
      this.stepReasoningChunks += 1;
      this.stepReasoningChars += delta.text.length;
    } else {
      if (this.stepFirstVisibleAt === null) {
        this.stepFirstVisibleAt = ts;
        this.stepFirstVisibleChars = delta.text.length;
      }
      this.stepLastVisibleAt = ts;
      this.stepVisibleChunks += 1;
    }
  }

  /**
   * Computes a live mid-stream decode speed estimate (for streaming UI updates)
   * without finalizing the step. Applies the same burst guardrails as
   * `finalizeStep()`.
   */
  getLiveDecodeTokPerSec(estimatedStepOutputTokens: number): number | null {
    const stepDecodeMs =
      this.stepFirstChunkAt !== null && this.stepLastChunkAt !== null
        ? Math.max(0, this.stepLastChunkAt - this.stepFirstChunkAt)
        : 0;
    const outTokens =
      Number.isFinite(estimatedStepOutputTokens) &&
      estimatedStepOutputTokens > 0
        ? estimatedStepOutputTokens
        : 0;
    const firstChunkTokens =
      outTokens > 1
        ? Math.min(
            outTokens - 1,
            Math.max(
              1,
              Math.round(this.stepFirstChunkChars / CHARS_PER_TOKEN_ESTIMATE),
            ),
          )
        : 0;
    const stepPostFirstTokens =
      outTokens > 1 ? Math.max(0, outTokens - firstChunkTokens) : 0;
    const includeCurrentStep =
      this.stepTotalChunks >= MIN_RELIABLE_CHUNKS &&
      stepDecodeMs >= MIN_RELIABLE_DECODE_MS &&
      stepPostFirstTokens >= MIN_POST_FIRST_TOKENS &&
      outTokens / this.stepTotalChunks <= MAX_TOKENS_PER_CHUNK;

    const combinedDecodeMs =
      this.totalDecodeMs + (includeCurrentStep ? stepDecodeMs : 0);
    const combinedTokens =
      this.totalDecodeTokens + (includeCurrentStep ? stepPostFirstTokens : 0);

    if (combinedDecodeMs >= MIN_RELIABLE_DECODE_MS && combinedTokens > 0) {
      return Math.round(combinedTokens / (combinedDecodeMs / 1000));
    }
    return null;
  }

  /**
   * Finalizes timing for the completed LLM step and updates turn accumulators.
   */
  finalizeStep(params: {
    outputTokens: number;
    reasoningTokens?: number | null;
    sdkTtftMs?: number | null;
  }): StepTimingResult {
    const { outputTokens, reasoningTokens, sdkTtftMs } = params;

    const outTokens =
      typeof outputTokens === "number" &&
      Number.isFinite(outputTokens) &&
      outputTokens > 0
        ? outputTokens
        : 0;

    const reasTokens =
      typeof reasoningTokens === "number" &&
      Number.isFinite(reasoningTokens) &&
      reasoningTokens > 0
        ? reasoningTokens
        : 0;

    const reasoningActuallyStreamed =
      reasTokens > 0 &&
      this.stepReasoningChunks >= 2 &&
      this.stepReasoningChars >= reasTokens * 1.2;
    const hiddenReasoning = reasTokens > 0 && !reasoningActuallyStreamed;

    const streamedTokens = hiddenReasoning
      ? Math.max(0, outTokens - reasTokens)
      : outTokens;

    const winFirstAt = hiddenReasoning
      ? this.stepFirstVisibleAt
      : this.stepFirstChunkAt;
    const winLastAt = hiddenReasoning
      ? this.stepLastVisibleAt
      : this.stepLastChunkAt;
    const winChunks = hiddenReasoning
      ? this.stepVisibleChunks
      : this.stepTotalChunks;
    const winFirstChars = hiddenReasoning
      ? this.stepFirstVisibleChars
      : this.stepFirstChunkChars;

    const ttftMs =
      typeof sdkTtftMs === "number" &&
      Number.isFinite(sdkTtftMs) &&
      sdkTtftMs >= 0
        ? Math.round(sdkTtftMs)
        : this.stepFirstChunkAt !== null && this.stepReqAt !== null
          ? Math.max(0, Math.round(this.stepFirstChunkAt - this.stepReqAt))
          : null;

    const decodeMs =
      winFirstAt !== null && winLastAt !== null
        ? Math.max(0, Math.round(winLastAt - winFirstAt))
        : null;

    const estFirstChunkTokens =
      streamedTokens > 1
        ? Math.min(
            streamedTokens - 1,
            Math.max(1, Math.round(winFirstChars / CHARS_PER_TOKEN_ESTIMATE)),
          )
        : 0;
    const postFirstTokens =
      streamedTokens > 1
        ? Math.max(0, streamedTokens - estFirstChunkTokens)
        : 0;

    const isReliableDecode =
      winChunks >= MIN_RELIABLE_CHUNKS &&
      decodeMs !== null &&
      decodeMs >= MIN_RELIABLE_DECODE_MS &&
      postFirstTokens >= MIN_POST_FIRST_TOKENS &&
      streamedTokens / winChunks <= MAX_TOKENS_PER_CHUNK;

    const decodeTokPerSec =
      isReliableDecode && decodeMs !== null
        ? Math.round(postFirstTokens / (decodeMs / 1000))
        : null;

    if (ttftMs !== null) {
      if (this.firstStepTtftMs === null) {
        this.firstStepTtftMs = ttftMs;
      }
      this.totalTtftMs += ttftMs;
      this.ttftStepCount += 1;
    }

    if (isReliableDecode && decodeMs !== null) {
      this.totalDecodeMs += decodeMs;
      this.totalDecodeTokens += postFirstTokens;
    }

    // Clear per-step cursors so a future un-marked call cannot reuse stale data.
    this.resetStepCursors();

    return {
      ttftMs,
      decodeMs,
      decodeTokPerSec,
      decodeTokens: isReliableDecode ? postFirstTokens : 0,
      includesHiddenReasoning: hiddenReasoning,
    };
  }

  /**
   * Returns aggregated TTFT and weighted pure decode throughput across all
   * finalized steps in this turn. Never divides by total turn wall-clock time.
   */
  getTurnSummary(): TurnSpeedSummary {
    const avgTtftMs =
      this.ttftStepCount > 0
        ? Math.round(this.totalTtftMs / this.ttftStepCount)
        : null;
    const totalTtftMs = this.ttftStepCount > 0 ? this.totalTtftMs : null;
    const totalDecodeMs = this.totalDecodeMs > 0 ? this.totalDecodeMs : null;
    const decodeTokPerSec =
      this.totalDecodeMs >= MIN_RELIABLE_DECODE_MS && this.totalDecodeTokens > 0
        ? Math.round(this.totalDecodeTokens / (this.totalDecodeMs / 1000))
        : null;

    return {
      firstStepTtftMs: this.firstStepTtftMs,
      avgTtftMs,
      totalTtftMs,
      totalDecodeMs,
      decodeTokPerSec,
    };
  }
}

/**
 * Aggregates turn-level TTFT and weighted pure decode throughput across
 * persisted multi-step breakdowns (including durable workflow segments).
 */
export function aggregateTurnSpeedFromSteps(
  steps: readonly StepSpeedInput[],
): TurnSpeedSummary {
  let firstStepTtftMs: number | null = null;
  let totalTtftMs = 0;
  let ttftStepCount = 0;
  let totalDecodeMs = 0;
  let totalDecodeTokens = 0;

  for (const step of steps) {
    if (
      typeof step.ttftMs === "number" &&
      Number.isFinite(step.ttftMs) &&
      step.ttftMs >= 0
    ) {
      const roundedTtft = Math.round(step.ttftMs);
      if (firstStepTtftMs === null) {
        firstStepTtftMs = roundedTtft;
      }
      totalTtftMs += roundedTtft;
      ttftStepCount += 1;
    }

    const validDecodeMs =
      typeof step.decodeMs === "number" &&
      Number.isFinite(step.decodeMs) &&
      step.decodeMs >= MIN_RELIABLE_DECODE_MS
        ? step.decodeMs
        : null;

    if (validDecodeMs !== null) {
      const stepTokens =
        typeof step.decodeTokens === "number" &&
        Number.isFinite(step.decodeTokens) &&
        step.decodeTokens > 0
          ? step.decodeTokens
          : typeof step.tps === "number" &&
              Number.isFinite(step.tps) &&
              step.tps > 0
            ? step.tps * (validDecodeMs / 1000)
            : 0;
      if (stepTokens > 0) {
        totalDecodeMs += validDecodeMs;
        totalDecodeTokens += stepTokens;
      }
    }
  }

  return {
    firstStepTtftMs,
    avgTtftMs:
      ttftStepCount > 0 ? Math.round(totalTtftMs / ttftStepCount) : null,
    totalTtftMs: ttftStepCount > 0 ? totalTtftMs : null,
    totalDecodeMs: totalDecodeMs > 0 ? Math.round(totalDecodeMs) : null,
    decodeTokPerSec:
      totalDecodeMs >= MIN_RELIABLE_DECODE_MS && totalDecodeTokens > 0
        ? Math.round(totalDecodeTokens / (totalDecodeMs / 1000))
        : null,
  };
}
