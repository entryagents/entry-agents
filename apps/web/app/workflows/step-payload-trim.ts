import type { ModelMessage } from "ai";

export const DEFAULT_SEGMENT_MAX_STEPS = 25;
export const MAX_SEGMENT_SERIALIZED_BYTES = 4 * 1024 * 1024; // 4 MB cumulative per segment
export const RECENT_UNTOUCHED_MESSAGES = 6;
export const MAX_HISTORICAL_TOOL_RESULT_CHARS = 8_000;
export const STRICT_HISTORICAL_TOOL_RESULT_CHARS = 2_000;
export const MAX_RECENT_TOOL_RESULT_CHARS = 200_000;
export const MAX_HISTORICAL_REASONING_CHARS = 3_000;
export const STRICT_HISTORICAL_TEXT_CHARS = 12_000;
export const STRICT_HISTORICAL_TOOL_INPUT_CHARS = 8_000;
export const STEP_PAYLOAD_STRICT_THRESHOLD_BYTES = 750_000;

const utf8Encoder = new TextEncoder();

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

function trimString(text: string, maxChars: number, label: string): string {
  if (text.length <= maxChars) {
    return text;
  }
  const head = Math.floor(maxChars * 0.75);
  const tail = Math.max(0, maxChars - head);
  return `${text.slice(0, head)}\n...[trimmed ${text.length - maxChars} chars of ${label} to keep workflow step payload bounded]...\n${tail > 0 ? text.slice(-tail) : ""}`;
}

function scrubDataUrl(text: string): string {
  if (!text.includes("data:image/") && !text.includes(";base64,")) {
    return text;
  }
  return text.replace(
    /data:[a-zA-Z0-9/+.-]+;base64,[A-Za-z0-9+/=]{256,}/g,
    "[inline base64 omitted from historical step payload]",
  );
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
  try {
    const serialized = JSON.stringify(value);
    if (serialized.length <= maxChars && !serialized.includes(";base64,")) {
      return value;
    }
    const scrubbed = scrubDataUrl(serialized);
    if (scrubbed.length <= maxChars) {
      return JSON.parse(scrubbed);
    }
    return {
      trimmedForStepPayload: true,
      originalChars: serialized.length,
      preview: trimString(scrubbed, maxChars, label),
    };
  } catch {
    return value;
  }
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
      const nextVal = trimToolOutputValue(output.value, maxToolChars, label);
      if (nextVal !== output.value) {
        changed = true;
        return {
          ...p,
          output: {
            ...output,
            value: nextVal,
          },
        };
      }
    } else if ("result" in p) {
      const nextVal = trimToolOutputValue(p.result, maxToolChars, label);
      if (nextVal !== p.result) {
        changed = true;
        return {
          ...p,
          result: nextVal,
        };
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

  if (msg.role === "assistant" && Array.isArray(msg.content)) {
    let changed = false;
    const nextContent = msg.content.map((part) => {
      if (!part || typeof part !== "object") {
        return part;
      }
      const p = part as Record<string, unknown>;
      if (
        p.type === "reasoning" &&
        typeof p.text === "string" &&
        p.text.length > MAX_HISTORICAL_REASONING_CHARS
      ) {
        changed = true;
        return {
          ...p,
          text: trimString(
            p.text,
            MAX_HISTORICAL_REASONING_CHARS,
            "older reasoning",
          ),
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
 * Bounds the serialized UTF-8 byte size of `ModelMessage[]` passed across
 * Vercel Workflow's `"use step"` boundary into `runAgentStep`.
 *
 * - Keeps normal recent messages (within `recentWindow`) intact while still
 *   capping pathological single tool outputs (>200 KB) so one dump cannot blow
 *   up step serialization.
 * - Preserves every `tool-call` / `tool-result` pairing (never drops messages).
 * - Trims oversized historical tool outputs & reasoning blocks, and falls back
 *   to a stricter pass (also capping historical text & tool-call inputs) if
 *   total UTF-8 bytes still exceed `strictThresholdBytes`.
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
  ): { next: ModelMessage[]; changed: boolean } => {
    let changed = false;
    const next = new Array<ModelMessage>(messages.length);
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      const trimmed =
        i < cutoff
          ? trimSingleHistoricalMessage(m, limitChars, strict)
          : trimToolMessage(
              m,
              MAX_RECENT_TOOL_RESULT_CHARS,
              "oversized recent tool output",
            );
      if (trimmed !== m) {
        changed = true;
      }
      next[i] = trimmed;
    }
    return { next: changed ? next : (messages as ModelMessage[]), changed };
  };

  let pass = applyPass(maxToolChars, false);
  let bytes = measureUtf8JsonBytes(pass.next);

  if (bytes > strictThresholdBytes && strictToolChars < maxToolChars) {
    const strict = applyPass(strictToolChars, true);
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
