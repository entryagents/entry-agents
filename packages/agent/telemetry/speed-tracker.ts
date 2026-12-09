/**
 * Pure, monotonic-clock LLM speed & TTFT telemetry tracker.
 *
 * Separates prefill/TTFT latency and tool execution wait time from pure LLM
 * token decode speed so multi-step tool-calling turns report true model decode
 * throughput (`tok/s`) and exact Time To First Token (`ttftMs`).
 */

const MODEL_OUTPUT_DELTA_TYPES = new Set([
  "text-delta",
  "reasoning-delta",
  "tool-input-delta",
  "tool-call-delta",
]);

const DELTA_TEXT_KEYS = [
  "text",
  "delta",
  "textDelta",
  "inputTextDelta",
  "argsTextDelta",
] as const;

const CHARS_PER_TOKEN_ESTIMATE = 3.5;
const MIN_RELIABLE_CHUNKS = 3;
const MIN_RELIABLE_DECODE_MS = 50;

export interface StepTimingResult {
  ttftMs: number | null;
  decodeMs: number | null;
  decodeTokPerSec: number | null;
  /** Post-first-chunk tokens counted toward reliable decode throughput (0 when burst-guarded). */
  decodeTokens: number;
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
      return value;
    }
  }

  return null;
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
  private stepChunkCount = 0;

  private firstStepTtftMs: number | null = null;
  private totalTtftMs = 0;
  private ttftStepCount = 0;
  private totalDecodeMs = 0;
  private totalDecodeTokens = 0;

  constructor(options?: TurnSpeedTrackerOptions) {
    this.now = options?.now ?? (() => performance.now());
  }

  /**
   * Call immediately before each LLM request (`prepareStep`, retry loop, or
   * `onLanguageModelCallStart`). Resets all per-step cursors so retries never
   * carry stale timestamps from failed attempts.
   */
  markModelCallStart(): void {
    this.stepReqAt = this.now();
    this.stepFirstChunkAt = null;
    this.stepLastChunkAt = null;
    this.stepFirstChunkChars = 0;
    this.stepChunkCount = 0;
  }

  /**
   * Feed every raw stream chunk from `streamText` / `ToolLoopAgent.stream`.
   * Only non-empty model output deltas advance `stepFirstChunkAt` and
   * `stepLastChunkAt`, making decode timing 100% immune to tool execution time.
   */
  onStreamChunk(chunk: unknown): void {
    const delta = extractModelDeltaText(chunk);
    if (!delta) {
      return;
    }

    const ts = this.now();
    if (this.stepFirstChunkAt === null) {
      this.stepFirstChunkAt = ts;
      this.stepFirstChunkChars = delta.length;
    }
    this.stepLastChunkAt = ts;
    this.stepChunkCount += 1;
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
      this.stepChunkCount >= MIN_RELIABLE_CHUNKS &&
      stepDecodeMs >= MIN_RELIABLE_DECODE_MS &&
      stepPostFirstTokens > 0;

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
    sdkTtftMs?: number | null;
  }): StepTimingResult {
    const { outputTokens, sdkTtftMs } = params;

    const ttftMs =
      typeof sdkTtftMs === "number" &&
      Number.isFinite(sdkTtftMs) &&
      sdkTtftMs >= 0
        ? Math.round(sdkTtftMs)
        : this.stepFirstChunkAt !== null && this.stepReqAt !== null
          ? Math.max(0, Math.round(this.stepFirstChunkAt - this.stepReqAt))
          : null;

    const decodeMs =
      this.stepFirstChunkAt !== null && this.stepLastChunkAt !== null
        ? Math.max(0, Math.round(this.stepLastChunkAt - this.stepFirstChunkAt))
        : null;

    const outTokens =
      typeof outputTokens === "number" &&
      Number.isFinite(outputTokens) &&
      outputTokens > 0
        ? outputTokens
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
    const postFirstTokens =
      outTokens > 1 ? Math.max(0, outTokens - firstChunkTokens) : 0;

    const isReliableDecode =
      this.stepChunkCount >= MIN_RELIABLE_CHUNKS &&
      decodeMs !== null &&
      decodeMs >= MIN_RELIABLE_DECODE_MS &&
      postFirstTokens > 0;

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
    this.stepReqAt = null;
    this.stepFirstChunkAt = null;
    this.stepLastChunkAt = null;
    this.stepFirstChunkChars = 0;
    this.stepChunkCount = 0;

    return {
      ttftMs,
      decodeMs,
      decodeTokPerSec,
      decodeTokens: isReliableDecode ? postFirstTokens : 0,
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
