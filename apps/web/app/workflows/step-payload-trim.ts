import type { ModelMessage } from "ai";

export const DEFAULT_SEGMENT_MAX_STEPS = 25;
export const MAX_SEGMENT_SERIALIZED_BYTES = 4 * 1024 * 1024; // 4 MB cumulative per segment
export const RECENT_UNTOUCHED_MESSAGES = 6;
export const MAX_HISTORICAL_TOOL_RESULT_CHARS = 8_000;
export const STRICT_HISTORICAL_TOOL_RESULT_CHARS = 2_000;
export const MAX_HISTORICAL_REASONING_CHARS = 3_000;
export const STEP_PAYLOAD_STRICT_THRESHOLD_BYTES = 750_000;

function trimString(text: string, maxChars: number, label: string): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.75);
  const tail = Math.max(0, maxChars - head);
  return `${text.slice(0, head)}\n...[trimmed ${text.length - maxChars} chars of older ${label} to keep workflow step payload bounded]...\n${tail > 0 ? text.slice(-tail) : ""}`;
}

function scrubDataUrl(text: string): string {
  if (!text.includes("data:image/") && !text.includes(";base64,")) return text;
  return text.replace(
    /data:[a-zA-Z0-9/+.-]+;base64,[A-Za-z0-9+/=]{256,}/g,
    "[inline base64 omitted from historical step payload]",
  );
}

function trimToolOutputValue(
  value: unknown,
  maxChars: number,
): unknown {
  if (typeof value === "string") {
    return trimString(scrubDataUrl(value), maxChars, "tool output");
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
      preview: trimString(scrubbed, maxChars, "tool output"),
    };
  } catch {
    return value;
  }
}

function trimSingleHistoricalMessage(
  msg: ModelMessage,
  maxToolChars: number,
): ModelMessage {
  if (msg.role === "tool" && Array.isArray(msg.content)) {
    let changed = false;
    const nextContent = msg.content.map((part) => {
      if (!part || typeof part !== "object") return part;
      const p = part as Record<string, unknown>;
      if (p.type !== "tool-result") return part;
      const output = p.output as Record<string, unknown> | undefined;
      if (output && typeof output === "object" && "value" in output) {
        const nextVal = trimToolOutputValue(output.value, maxToolChars);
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
        const nextVal = trimToolOutputValue(p.result, maxToolChars);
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
    return changed
      ? ({ ...msg, content: nextContent } as ModelMessage)
      : msg;
  }

  if (msg.role === "assistant" && Array.isArray(msg.content)) {
    let changed = false;
    const nextContent = msg.content.map((part) => {
      if (!part || typeof part !== "object") return part;
      const p = part as Record<string, unknown>;
      if (
        p.type === "reasoning" &&
        typeof p.text === "string" &&
        p.text.length > MAX_HISTORICAL_REASONING_CHARS
      ) {
        changed = true;
        return {
          ...p,
          text: trimString(p.text, MAX_HISTORICAL_REASONING_CHARS, "reasoning"),
        };
      }
      return part;
    });
    return changed
      ? ({ ...msg, content: nextContent } as ModelMessage)
      : msg;
  }

  return msg;
}

/**
 * Bounds the serialized size of `ModelMessage[]` passed across Vercel Workflow's
 * `"use step"` boundary into `runAgentStep`.
 *
 * - Always keeps the latest `recentWindow` messages completely intact.
 * - Preserves every `tool-call` / `tool-result` pairing (never drops messages).
 * - Trims oversized historical tool outputs & reasoning blocks, and falls back
 *   to a stricter pass if total JSON bytes still exceed `strictThresholdBytes`.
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
  const maxToolChars = options?.maxToolChars ?? MAX_HISTORICAL_TOOL_RESULT_CHARS;
  const strictToolChars =
    options?.strictToolChars ?? STRICT_HISTORICAL_TOOL_RESULT_CHARS;
  const strictThresholdBytes =
    options?.strictThresholdBytes ?? STEP_PAYLOAD_STRICT_THRESHOLD_BYTES;

  if (messages.length <= recentWindow) {
    let bytes = 0;
    try {
      bytes = JSON.stringify(messages).length;
    } catch {
      bytes = 0;
    }
    return {
      messages: messages as ModelMessage[],
      serializedBytes: bytes,
      wasTrimmed: false,
    };
  }

  const cutoff = messages.length - recentWindow;
  const applyPass = (limitChars: number): { next: ModelMessage[]; changed: boolean } => {
    let changed = false;
    const next = new Array<ModelMessage>(messages.length);
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      if (i < cutoff) {
        const trimmed = trimSingleHistoricalMessage(m, limitChars);
        if (trimmed !== m) changed = true;
        next[i] = trimmed;
      } else {
        next[i] = m;
      }
    }
    return { next, changed };
  };

  let pass = applyPass(maxToolChars);
  let bytes = 0;
  try {
    bytes = JSON.stringify(pass.next).length;
  } catch {
    bytes = 0;
  }

  if (bytes > strictThresholdBytes && strictToolChars < maxToolChars) {
    const strict = applyPass(strictToolChars);
    pass = {
      next: strict.next,
      changed: pass.changed || strict.changed,
    };
    try {
      bytes = JSON.stringify(pass.next).length;
    } catch {
      bytes = 0;
    }
  }

  return {
    messages: pass.next,
    serializedBytes: bytes,
    wasTrimmed: pass.changed,
  };
}
