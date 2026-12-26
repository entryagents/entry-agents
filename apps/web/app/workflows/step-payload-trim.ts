import type { ModelMessage } from "ai";

export const DEFAULT_SEGMENT_MAX_STEPS = 25;
// 25 steps x ~700 KB bounded per-step payload ~= 17.5 MB; use 16 MB so the
// byte budget hands off roughly in step with the 25-step cap instead of after
// ~5 steps.
export const MAX_SEGMENT_SERIALIZED_BYTES = 16 * 1024 * 1024;
export const RECENT_UNTOUCHED_MESSAGES = 6;
export const MAX_HISTORICAL_TOOL_RESULT_CHARS = 8_000;
export const STRICT_HISTORICAL_TOOL_RESULT_CHARS = 2_000;
export const MAX_RECENT_TOOL_RESULT_CHARS = 200_000;
export const STRICT_RECENT_TOOL_RESULT_CHARS = 25_000;
export const MAX_HISTORICAL_REASONING_CHARS = 3_000;
export const STRICT_HISTORICAL_REASONING_CHARS = 800;
export const STRICT_HISTORICAL_TEXT_CHARS = 12_000;
export const STRICT_HISTORICAL_TOOL_INPUT_CHARS = 8_000;
export const STEP_PAYLOAD_STRICT_THRESHOLD_BYTES = 750_000;
// Hard cap applied to recent assistant text / user text / tool-call inputs
// when the payload still exceeds the strict threshold after the main pass.
export const HARD_CAP_RECENT_TEXT_CHARS = 100_000;

const utf8Encoder = new TextEncoder();
const TRIM_MARKER_RE = /\.\.\.\[trimmed \d+ chars of [^\]]+\]\.\.\./;

export function measureUtf8JsonBytes(value: unknown): number {
  try {
    const json = JSON.stringify(value);
    if (typeof json !== "string") {
      return Number.MAX_SAFE_INTEGER;
    }
    return typeof Buffer !== "undefined"
      ? Buffer.byteLength(json, "utf8")
      : utf8Encoder.encode(json).byteLength;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

/** Byte-to-text-token heuristics must not treat image/file payloads as text.
 * Inspect only SDK content-part containers, not arbitrary large JSON bodies. */
export function hasMediaPayload(messages: readonly ModelMessage[]): boolean {
  const hasMediaPart = (part: unknown): boolean => {
    if (!part || typeof part !== "object") return false;
    const record = part as Record<string, unknown>;
    if (
      ["image", "file", "file-data", "image-data", "audio"].includes(
        String(record.type),
      )
    )
      return true;
    const mediaParts = (value: unknown) =>
      Array.isArray(value) && value.some(hasMediaPart);
    if (record.type !== "tool-result") return false;
    if (mediaParts(record.content)) return true;
    const output = record.output;
    return Boolean(
      output &&
      typeof output === "object" &&
      "type" in output &&
      output.type === "content" &&
      "value" in output &&
      mediaParts(output.value),
    );
  };
  return messages.some(
    (message) =>
      Array.isArray(message.content) && message.content.some(hasMediaPart),
  );
}

/** True when a code unit is a UTF-16 high surrogate. */
function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** True when a code unit is a UTF-16 low surrogate. */
function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Deterministic, idempotent text trimmer. The marker length is accounted for
 * in the budget (result never exceeds `maxChars`) and surrogate pairs are
 * never split.
 */
function trimString(text: string, maxChars: number, label: string): string {
  if (text.length <= maxChars) {
    return text;
  }
  // Idempotence: strip any existing trim marker from the source before
  // re-applying head/tail so only the kept content is re-budgeted and the
  // marker can never bypass the maxChars contract.
  const markerMatch = TRIM_MARKER_RE.exec(text);
  const source = markerMatch ? text.replace(markerMatch[0], "") : text;
  if (source.length <= maxChars) {
    return source;
  }
  // Compute the omitted count against the FINAL kept chars so the message is
  // exact, then shrink head/tail until result.length <= maxChars.
  const sampleHead = Math.floor(maxChars * 0.75);
  const sampleOmitted = source.length - sampleHead;
  const marker = `\n...[trimmed ${sampleOmitted} chars of ${label} to keep workflow step payload bounded]...\n`;
  const budget = Math.max(0, maxChars - marker.length);
  if (budget === 0) {
    return marker.slice(0, maxChars);
  }
  let head = Math.floor(budget * 0.75);
  let tail = budget - head;
  // Do not split a surrogate pair at the head boundary.
  if (head > 0 && isHighSurrogate(source.charCodeAt(head - 1))) {
    head = Math.max(0, head - 1);
  }
  // Do not split a surrogate pair at the tail boundary.
  const tailStart = source.length - tail;
  if (
    tail > 0 &&
    tailStart > 0 &&
    isLowSurrogate(source.charCodeAt(tailStart))
  ) {
    tail = Math.max(0, tail - 1);
  }
  const headText = source.slice(0, head);
  const tailText = tail > 0 ? source.slice(source.length - tail) : "";
  return `${headText}${marker}${tailText}`;
}

function scrubDataUrl(text: string): string {
  if (!text.includes("data:image/") && !text.includes(";base64,")) {
    return text;
  }
  return text.replace(
    /data:[a-zA-Z0-9/+.-]+;base64,[A-Za-z0-9+/=]{256,}/g,
    "[inline base64 omitted from step payload]",
  );
}

/**
 * Shape-preserving recursive trimmer for structured values. Any string leaf
 * is trimmed in place; arrays and object keys keep their shape so tool-result
 * and tool-input wire contracts are preserved.
 */
type TrimBudget = { remaining: number };

function spendBudgetForString(
  text: string,
  budget: TrimBudget,
  maxChars: number,
  label: string,
): string {
  const scrubbed = scrubDataUrl(text);
  if (scrubbed.length <= maxChars && scrubbed.length <= budget.remaining) {
    budget.remaining -= scrubbed.length;
    return scrubbed === text ? text : scrubbed;
  }
  const limit = Math.max(0, Math.min(maxChars, budget.remaining));
  const trimmed = trimString(scrubbed, limit, label);
  budget.remaining = Math.max(0, budget.remaining - trimmed.length);
  return trimmed;
}

/**
 * Shape-preserving recursive trimmer for structured values. The `budget`
 * bounds the TOTAL characters across the whole value (not per leaf), so a
 * multi-part content array or many-key object cannot stay multi-megabyte.
 */
function trimStructuredValue(
  value: unknown,
  maxChars: number,
  label: string,
  budget?: TrimBudget,
  depth = 0,
): unknown {
  const activeBudget = budget ?? { remaining: maxChars };
  if (typeof value === "string") {
    return spendBudgetForString(value, activeBudget, maxChars, label);
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (depth > 8) {
    // Preserve container shape at extreme depth instead of stringifying.
    return Array.isArray(value) ? [] : {};
  }
  if (activeBudget.remaining <= 0) {
    // Out of budget: collapse remaining leaves to an empty/truncated marker
    // while keeping the container shape.
    if (Array.isArray(value)) return [];
    return {};
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next: unknown[] = [];
    for (const item of value) {
      if (activeBudget.remaining <= 0) {
        changed = true;
        break;
      }
      const trimmed = trimStructuredValue(
        item,
        maxChars,
        label,
        activeBudget,
        depth + 1,
      );
      if (trimmed !== item) changed = true;
      next.push(trimmed);
    }
    return changed ? next : value;
  }
  const record = value as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (activeBudget.remaining <= 0) {
      changed = true;
      // drop remaining keys entirely (still a plain object)
      continue;
    }
    const trimmed = trimStructuredValue(
      v,
      maxChars,
      label,
      activeBudget,
      depth + 1,
    );
    if (trimmed !== v) changed = true;
    next[k] = trimmed;
  }
  return changed ? next : value;
}

function trimToolOutputValue(
  value: unknown,
  maxChars: number,
  label = "older tool output",
): unknown {
  if (typeof value === "string") {
    return trimString(scrubDataUrl(value), maxChars, label);
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  // Preserve container shape: arrays stay arrays (content outputs), objects
  // stay objects. Large strings are trimmed in place under ONE aggregate
  // budget for the entire value.
  try {
    const serialized = JSON.stringify(value);
    if (serialized.length <= maxChars && !serialized.includes(";base64,")) {
      return value;
    }
    const scrubbed = scrubDataUrl(serialized);
    if (scrubbed.length <= maxChars) {
      return JSON.parse(scrubbed);
    }
  } catch {
    // fall through to recursive trim
  }
  return trimStructuredValue(value, maxChars, label, { remaining: maxChars });
}

/**
 * Trim a `ToolResultPart` honoring the AI SDK output union: for
 * `type: "content"`, `value` must stay an array of content parts; for
 * `text`/`json`, the trimmed value keeps its shape too.
 */
function trimToolResultOutput(
  output: Record<string, unknown>,
  maxChars: number,
  label: string,
): Record<string, unknown> {
  if (!("value" in output)) return output;
  const nextVal = trimToolOutputValue(output.value, maxChars, label);
  if (nextVal === output.value) return output;
  return { ...output, value: nextVal };
}

function trimToolMessage(
  msg: ModelMessage,
  maxToolChars: number,
  label: string,
): ModelMessage {
  if (msg.role !== "tool" || !Array.isArray(msg.content)) {
    return msg;
  }
  let changed = false;
  const nextContent = msg.content.map((part) => {
    if (!part || typeof part !== "object") {
      return part;
    }
    const p = part as Record<string, unknown>;
    if (p.type !== "tool-result") {
      return part;
    }
    const output = p.output as Record<string, unknown> | undefined;
    if (output && typeof output === "object" && "value" in output) {
      const nextOutput = trimToolResultOutput(output, maxToolChars, label);
      if (nextOutput !== output) {
        changed = true;
        return { ...p, output: nextOutput };
      }
    } else if ("result" in p) {
      const nextVal = trimToolOutputValue(p.result, maxToolChars, label);
      if (nextVal !== p.result) {
        changed = true;
        return { ...p, result: nextVal };
      }
    }
    return part;
  });
  return changed ? ({ ...msg, content: nextContent } as ModelMessage) : msg;
}

function trimTextParts(
  msg: ModelMessage,
  maxChars: number,
  label: string,
): ModelMessage {
  if (typeof msg.content === "string") {
    const trimmed = trimString(scrubDataUrl(msg.content), maxChars, label);
    return trimmed === msg.content
      ? msg
      : ({ ...msg, content: trimmed } as ModelMessage);
  }
  if (!Array.isArray(msg.content)) return msg;
  let changed = false;
  const nextContent = msg.content.map((part) => {
    if (!part || typeof part !== "object") return part;
    const p = part as Record<string, unknown>;
    if (typeof p.text === "string") {
      const trimmed = trimString(scrubDataUrl(p.text), maxChars, label);
      if (trimmed !== p.text) {
        changed = true;
        return { ...p, text: trimmed };
      }
    }
    return part;
  });
  return changed ? ({ ...msg, content: nextContent } as ModelMessage) : msg;
}

function trimSingleHistoricalMessage(
  msg: ModelMessage,
  maxToolChars: number,
  strict: boolean,
): ModelMessage {
  if (msg.role === "tool" && Array.isArray(msg.content)) {
    return trimToolMessage(msg, maxToolChars, "older tool output");
  }

  if (msg.role === "user") {
    // Leave historical user messages intact in the normal pass; only bound
    // them in the strict pass when the payload is still over threshold, using
    // the dedicated user-text limit (not the tool-result limit).
    if (!strict) {
      return msg;
    }
    return trimTextParts(
      msg,
      STRICT_HISTORICAL_TEXT_CHARS,
      "older user message",
    );
  }

  if (msg.role === "assistant" && Array.isArray(msg.content)) {
    let changed = false;
    const nextContent = msg.content.map((part) => {
      if (!part || typeof part !== "object") {
        return part;
      }
      const p = part as Record<string, unknown>;
      const reasoningLimit = strict
        ? STRICT_HISTORICAL_REASONING_CHARS
        : MAX_HISTORICAL_REASONING_CHARS;
      if (
        p.type === "reasoning" &&
        typeof p.text === "string" &&
        p.text.length > reasoningLimit
      ) {
        changed = true;
        // Trimmed reasoning can no longer carry a valid provider signature;
        // downgrade it to a plain text part so signed-thinking providers
        // (Anthropic/Google) never reject an unsigned/mismatched block.
        return {
          type: "text",
          text: trimString(p.text, reasoningLimit, "older reasoning"),
        };
      }
      if (
        strict &&
        p.type === "text" &&
        typeof p.text === "string" &&
        p.text.length > STRICT_HISTORICAL_TEXT_CHARS
      ) {
        changed = true;
        return {
          ...p,
          text: trimString(
            p.text,
            STRICT_HISTORICAL_TEXT_CHARS,
            "older assistant text",
          ),
        };
      }
      if (strict && p.type === "tool-call" && "input" in p) {
        const nextInput = trimToolOutputValue(
          p.input,
          STRICT_HISTORICAL_TOOL_INPUT_CHARS,
          "older tool-call input",
        );
        if (nextInput !== p.input) {
          changed = true;
          return {
            ...p,
            input: nextInput,
          };
        }
      }
      return part;
    });
    return changed ? ({ ...msg, content: nextContent } as ModelMessage) : msg;
  }

  return msg;
}

/**
 * Hard cap for recent messages when the payload is still over budget:
 * trims large user/assistant text and tool-call inputs while leaving recent
 * tool results to their 200 KB cap.
 */
function hardCapRecentMessage(msg: ModelMessage): ModelMessage {
  if (msg.role === "user") {
    return trimTextParts(
      msg,
      HARD_CAP_RECENT_TEXT_CHARS,
      "recent user message",
    );
  }
  if (msg.role === "assistant" && Array.isArray(msg.content)) {
    let changed = false;
    const nextContent = msg.content.map((part) => {
      if (!part || typeof part !== "object") return part;
      const p = part as Record<string, unknown>;
      if (
        (p.type === "text" || p.type === "reasoning") &&
        typeof p.text === "string" &&
        p.text.length > HARD_CAP_RECENT_TEXT_CHARS
      ) {
        changed = true;
        const trimmedText = trimString(
          p.text,
          HARD_CAP_RECENT_TEXT_CHARS,
          "recent assistant text",
        );
        if (p.type === "reasoning") {
          return { type: "text", text: trimmedText };
        }
        return { ...p, text: trimmedText };
      }
      if (p.type === "tool-call" && "input" in p) {
        const nextInput = trimToolOutputValue(
          p.input,
          HARD_CAP_RECENT_TEXT_CHARS,
          "recent tool-call input",
        );
        if (nextInput !== p.input) {
          changed = true;
          return { ...p, input: nextInput };
        }
      }
      return part;
    });
    return changed ? ({ ...msg, content: nextContent } as ModelMessage) : msg;
  }
  return trimTextParts(msg, HARD_CAP_RECENT_TEXT_CHARS, "recent message");
}

/**
 * Bounds the serialized UTF-8 byte size of `ModelMessage[]` passed across
 * Vercel Workflow's `"use step"` boundary into `runAgentStep`.
 *
 * - Keeps normal recent messages (within `recentWindow`) intact while still
 *   capping pathological single tool outputs (>200 KB) so one dump cannot blow
 *   up step serialization.
 * - Preserves every `tool-call` / `tool-result` pairing (never drops messages)
 *   and preserves tool-result output shapes (content outputs stay arrays).
 * - Trims oversized historical tool outputs, reasoning, user text, and (if a
 *   strict pass is needed) assistant text & tool-call inputs. Trimming is
 *   deterministic and idempotent: once a message is trimmed it stays at that
 *   content on later steps (stable prompt prefix for KV caching).
 * - If the payload still exceeds `strictThresholdBytes`, a hard-cap pass also
 *   bounds recent user/assistant text & tool-call inputs.
 */
export function boundStepModelMessagesForSerialization(
  messages: readonly ModelMessage[],
  options?: {
    recentWindow?: number;
    maxToolChars?: number;
    strictToolChars?: number;
    strictThresholdBytes?: number;
  },
): {
  messages: ModelMessage[];
  serializedBytes: number;
  wasTrimmed: boolean;
} {
  const recentWindow = options?.recentWindow ?? RECENT_UNTOUCHED_MESSAGES;
  const maxToolChars =
    options?.maxToolChars ?? MAX_HISTORICAL_TOOL_RESULT_CHARS;
  const strictToolChars =
    options?.strictToolChars ?? STRICT_HISTORICAL_TOOL_RESULT_CHARS;
  const strictThresholdBytes =
    options?.strictThresholdBytes ?? STEP_PAYLOAD_STRICT_THRESHOLD_BYTES;

  const cutoff = Math.max(0, messages.length - recentWindow);
  const applyPass = (
    limitChars: number,
    strict: boolean,
    hardCapRecent: boolean,
  ): { next: ModelMessage[]; changed: boolean } => {
    let changed = false;
    const next: ModelMessage[] = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      let trimmed: ModelMessage;
      if (i < cutoff) {
        trimmed = trimSingleHistoricalMessage(m, limitChars, strict);
      } else {
        // In the strict pass, tighten older recent tool results, but keep the
        // very latest tool output (the one the model just received) at the
        // normal cap so a fresh read stays actionable. Respect an explicit
        // caller limit via `limitChars`.
        const strictRecentCap = Math.max(
          1,
          Math.min(STRICT_RECENT_TOOL_RESULT_CHARS, limitChars),
        );
        const recentToolCap = strict
          ? i === messages.length - 1
            ? MAX_RECENT_TOOL_RESULT_CHARS
            : strictRecentCap
          : MAX_RECENT_TOOL_RESULT_CHARS;
        trimmed = trimToolMessage(
          m,
          recentToolCap,
          "oversized recent tool output",
        );
        if (hardCapRecent) {
          trimmed = hardCapRecentMessage(trimmed);
        }
      }
      if (trimmed !== m) {
        changed = true;
      }
      next.push(trimmed);
    }
    return { next: changed ? next : (messages as ModelMessage[]), changed };
  };

  let pass = applyPass(maxToolChars, false, false);
  let bytes = measureUtf8JsonBytes(pass.next);

  if (bytes > strictThresholdBytes) {
    const strict = applyPass(
      Math.min(strictToolChars, maxToolChars),
      true,
      true,
    );
    pass = {
      next: strict.next,
      changed: pass.changed || strict.changed,
    };
    bytes = measureUtf8JsonBytes(pass.next);
  }

  return {
    messages: pass.next,
    serializedBytes: bytes,
    wasTrimmed: pass.changed,
  };
}
