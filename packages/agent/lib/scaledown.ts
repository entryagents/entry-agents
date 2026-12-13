/**
 * ScaleDown (scaledown.ai) integration for Entry Agents.
 *
 * Three focused, cache-safe capabilities:
 * 1. `scaleDownCompress`  — Compresses oversized noisy tool outputs (web fetches,
 *    long shell logs) *before* they enter message history, keeping KV prompt
 *    caches intact while preventing context bloat. Never used on exact code
 *    edits or file reads.
 * 2. `scaleDownSummarize` — Fast, low-cost primary summarizer for Tier-2
 *    conversation compaction checkpoints, with automatic fallback to the
 *    session's gateway LLM.
 * 3. `scaleDownClassify`  — Fast prompt complexity classifier for Auto Mode
 *    (`fast` vs `planner`), with heuristic fallback when unconfigured or slow.
 */

const COMPRESS_ENDPOINT = "https://api.scaledown.xyz/compress/raw/";
const SUMMARIZE_ENDPOINT = "https://api.scaledown.ai/v1/chat/completions";
const CLASSIFY_ENDPOINT = "https://api.scaledown.xyz/classify";

const DEFAULT_COMPRESS_TIMEOUT_MS = 4_500;
const DEFAULT_SUMMARIZE_TIMEOUT_MS = 10_000;
const DEFAULT_CLASSIFY_TIMEOUT_MS = 2_000;

export const SCALEDOWN_COMPRESS_MIN_CHARS = 4_000;

export type ScaleDownFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface ScaleDownCompressOptions {
  context: string;
  prompt: string;
  model?: string;
  rate?: "auto" | number;
  timeoutMs?: number;
  apiKey?: string;
  fetchImpl?: ScaleDownFetch;
}

export interface ScaleDownCompressResult {
  compressedText: string;
  originalTokens?: number;
  compressedTokens?: number;
  compressionRatio?: number;
}

export interface ScaleDownSummarizeOptions {
  text: string;
  instructions?: string;
  maxTokens?: number;
  timeoutMs?: number;
  apiKey?: string;
  fetchImpl?: ScaleDownFetch;
}

export interface ScaleDownClassifyLabel {
  name: string;
  rubric: string;
}

export interface ScaleDownClassifyOptions {
  text: string;
  labels: ScaleDownClassifyLabel[];
  timeoutMs?: number;
  apiKey?: string;
  fetchImpl?: ScaleDownFetch;
}

export interface ScaleDownClassifyResult {
  topLabel: string;
  scores: Record<string, number>;
}

export function getScaleDownApiKey(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const key = env.SCALEDOWN_API_KEY?.trim();
  return key && key.length > 0 ? key : null;
}

export function isScaleDownConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return getScaleDownApiKey(env) !== null;
}

function createTimeoutSignal(timeoutMs: number): AbortSignal {
  if (typeof AbortSignal !== "undefined" && "timeout" in AbortSignal) {
    return AbortSignal.timeout(timeoutMs);
  }
  const controller = new AbortController();
  setTimeout(() => controller.abort(), timeoutMs);
  return controller.signal;
}

export async function scaleDownCompress(
  options: ScaleDownCompressOptions,
): Promise<ScaleDownCompressResult | null> {
  const apiKey = options.apiKey?.trim() || getScaleDownApiKey();
  if (!apiKey) return null;

  const context = options.context;
  if (!context || context.length < SCALEDOWN_COMPRESS_MIN_CHARS) {
    return null;
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMPRESS_TIMEOUT_MS;

  try {
    const response = await fetchFn(COMPRESS_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
      },
      body: JSON.stringify({
        context,
        prompt: options.prompt,
        ...(options.model ? { model: options.model } : {}),
        scaledown: {
          rate: options.rate ?? "auto",
        },
      }),
      signal: createTimeoutSignal(timeoutMs),
    });

    if (!response.ok) {
      return null;
    }

    const payload = (await response.json()) as {
      successful?: boolean;
      compressed_prompt?: string;
      results?: {
        compressed_prompt?: string;
        original_prompt_tokens?: number;
        compressed_prompt_tokens?: number;
        compression_ratio?: number;
      };
    };

    const compressed =
      payload.results?.compressed_prompt ?? payload.compressed_prompt ?? "";
    const trimmed = compressed.trim();
    if (!trimmed || trimmed.length >= context.length) {
      return null;
    }

    const originalTokens = payload.results?.original_prompt_tokens;
    const compressedTokens = payload.results?.compressed_prompt_tokens;
    const compressionRatio = payload.results?.compression_ratio;

    return {
      compressedText: trimmed,
      ...(typeof originalTokens === "number" ? { originalTokens } : {}),
      ...(typeof compressedTokens === "number" ? { compressedTokens } : {}),
      ...(typeof compressionRatio === "number" ? { compressionRatio } : {}),
    };
  } catch {
    return null;
  }
}

export async function scaleDownSummarize(
  options: ScaleDownSummarizeOptions,
): Promise<string | null> {
  const apiKey = options.apiKey?.trim() || getScaleDownApiKey();
  if (!apiKey) return null;

  const text = options.text.trim();
  if (!text) return null;

  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SUMMARIZE_TIMEOUT_MS;

  const messages: Array<{ role: "system" | "user"; content: string }> = [];
  if (options.instructions?.trim()) {
    messages.push({ role: "system", content: options.instructions.trim() });
  }
  messages.push({ role: "user", content: text });

  try {
    const response = await fetchFn(SUMMARIZE_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: "summarize",
        messages,
        max_tokens: options.maxTokens ?? 1600,
      }),
      signal: createTimeoutSignal(timeoutMs),
    });

    if (!response.ok) {
      return null;
    }

    const payload = (await response.json()) as {
      choices?: Array<{
        message?: { content?: string | null };
      }>;
    };

    const content = payload.choices?.[0]?.message?.content?.trim();
    return content && content.length > 0 ? content : null;
  } catch {
    return null;
  }
}

export async function scaleDownClassify(
  options: ScaleDownClassifyOptions,
): Promise<ScaleDownClassifyResult | null> {
  const apiKey = options.apiKey?.trim() || getScaleDownApiKey();
  if (!apiKey) return null;

  const text = options.text.trim();
  if (!text || options.labels.length === 0) return null;

  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLASSIFY_TIMEOUT_MS;

  try {
    const response = await fetchFn(CLASSIFY_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
      },
      body: JSON.stringify({
        text,
        labels: options.labels,
      }),
      signal: createTimeoutSignal(timeoutMs),
    });

    if (!response.ok) {
      return null;
    }

    const payload = (await response.json()) as {
      top_label?: string;
      scores?: Record<string, number>;
      labels?: Array<{ name?: string; score?: number }>;
    };

    const scores: Record<string, number> = {};
    if (payload.scores && typeof payload.scores === "object") {
      for (const [k, v] of Object.entries(payload.scores)) {
        if (typeof v === "number" && Number.isFinite(v)) {
          scores[k] = v;
        }
      }
    } else if (Array.isArray(payload.labels)) {
      for (const entry of payload.labels) {
        if (
          typeof entry.name === "string" &&
          typeof entry.score === "number" &&
          Number.isFinite(entry.score)
        ) {
          scores[entry.name] = entry.score;
        }
      }
    }

    let topLabel =
      typeof payload.top_label === "string" ? payload.top_label.trim() : "";
    if (!topLabel) {
      let bestScore = -Infinity;
      for (const [name, score] of Object.entries(scores)) {
        if (score > bestScore) {
          bestScore = score;
          topLabel = name;
        }
      }
    }

    if (!topLabel) return null;
    return { topLabel, scores };
  } catch {
    return null;
  }
}

const AUTO_ROUTE_CLASSIFY_LABELS: ScaleDownClassifyLabel[] = [
  {
    name: "fast",
    rubric:
      "Simple question, greeting, quick lookup, single-line tweak, explanation, or short conversational turn that does not require multi-file planning or deep architectural reasoning.",
  },
  {
    name: "planner",
    rubric:
      "Multi-step software engineering task, feature implementation, debugging complex bugs, refactoring across files, architecture design, database schema changes, API integration, or deployment workflow.",
  },
];

export async function classifyPromptComplexityWithScaleDown(
  promptText: string,
  options?: {
    timeoutMs?: number;
    apiKey?: string;
    fetchImpl?: ScaleDownFetch;
  },
): Promise<"fast" | "planner" | null> {
  const trimmed = promptText.trim();
  if (!trimmed) return null;

  const result = await scaleDownClassify({
    text: trimmed.slice(0, 4_000),
    labels: AUTO_ROUTE_CLASSIFY_LABELS,
    ...options,
  });

  if (!result) return null;
  const normalized = result.topLabel.toLowerCase();
  if (normalized === "fast" || normalized === "planner") {
    return normalized;
  }
  return null;
}
