import type { SecretRedactor } from "@entry-agents/agent";
import type { WebAgentUIMessage } from "@/app/types";

const REPLACEMENT_CHAR = "\uFFFD";

/**
 * Removes NUL bytes (`\u0000`) and repairs unpaired UTF-16 surrogates so strings
 * serialized into PostgreSQL `jsonb` columns never fail with SQLSTATE `22P05`
 * (`unsupported Unicode escape sequence`) or `22021` (`invalid byte sequence`).
 *
 * Valid UTF-16 surrogate pairs (emojis, supplementary CJK, math symbols) are
 * preserved verbatim. Clean strings without NUL or surrogate code units return
 * immediately without allocating.
 */
export function stripPostgresUnsafeUnicode(text: string): string {
  const len = text.length;
  let needsRepair = false;

  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code === 0) {
      needsRepair = true;
      break;
    }
    if (code >= 0xd800 && code <= 0xdfff) {
      if (
        code <= 0xdbff &&
        i + 1 < len &&
        text.charCodeAt(i + 1) >= 0xdc00 &&
        text.charCodeAt(i + 1) <= 0xdfff
      ) {
        i++; // Valid surrogate pair
        continue;
      }
      needsRepair = true;
      break;
    }
  }

  if (!needsRepair) {
    return text;
  }

  let out = "";
  let chunkStart = 0;

  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code === 0) {
      if (i > chunkStart) {
        out += text.slice(chunkStart, i);
      }
      chunkStart = i + 1;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdfff) {
      if (
        code <= 0xdbff &&
        i + 1 < len &&
        text.charCodeAt(i + 1) >= 0xdc00 &&
        text.charCodeAt(i + 1) <= 0xdfff
      ) {
        i++; // Keep valid surrogate pair in current slice
        continue;
      }
      if (i > chunkStart) {
        out += text.slice(chunkStart, i);
      }
      out += REPLACEMENT_CHAR;
      chunkStart = i + 1;
    }
  }

  if (chunkStart < len) {
    out += text.slice(chunkStart);
  }
  return out;
}

/**
 * Recursively sanitizes any JSON-serializable value (strings, object keys,
 * arrays, nested plain objects) to strip PostgreSQL-invalid NUL bytes and
 * unpaired UTF-16 surrogates. Preserves object identity when nothing changes.
 */
const MAX_SANITIZE_JSON_DEPTH = 128;

export function sanitizePostgresJsonValue<V>(
  value: V,
  seen = new WeakSet<object>(),
  depth = 0,
): V {
  if (typeof value === "string") {
    return stripPostgresUnsafeUnicode(value) as V;
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (value instanceof Date) {
    return value;
  }
  if (depth >= MAX_SANITIZE_JSON_DEPTH) {
    return "[Max nesting depth exceeded]" as V;
  }
  if (seen.has(value)) {
    return "[Circular]" as V;
  }

  if (Array.isArray(value)) {
    seen.add(value);
    let changed = false;
    const next: unknown[] = [];
    for (const orig of value) {
      const cleaned = sanitizePostgresJsonValue(orig, seen, depth + 1);
      next.push(cleaned);
      if (cleaned !== orig) {
        changed = true;
      }
    }
    seen.delete(value);
    return (changed ? next : value) as V;
  }

  seen.add(value);
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const reservedCleanKeys = new Set<string>();
  for (const key of keys) {
    if (stripPostgresUnsafeUnicode(key) === key) {
      reservedCleanKeys.add(key);
    }
  }
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const key of keys) {
    const baseCleanKey = stripPostgresUnsafeUnicode(key);
    const isDirtyKey = baseCleanKey !== key;
    let cleanKey = baseCleanKey;
    if (
      Object.hasOwn(next, cleanKey) ||
      (isDirtyKey && reservedCleanKeys.has(cleanKey))
    ) {
      let suffix = 1;
      while (
        Object.hasOwn(next, `${baseCleanKey}__dup${suffix}`) ||
        reservedCleanKeys.has(`${baseCleanKey}__dup${suffix}`)
      ) {
        suffix += 1;
      }
      cleanKey = `${baseCleanKey}__dup${suffix}`;
    }
    const orig = record[key];
    const cleaned = sanitizePostgresJsonValue(orig, seen, depth + 1);
    if (cleanKey !== key || cleaned !== orig) {
      changed = true;
    }
    Object.defineProperty(next, cleanKey, {
      value: cleaned,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  seen.delete(value);
  return (changed ? next : value) as V;
}

/**
 * Strips heavy binary payloads (e.g. base64 image data URLs, binary file blobs, video streams),
 * scrubs PostgreSQL-illegal NUL bytes and unpaired UTF-16 surrogates (preventing JSONB `22P05`
 * persistence crashes), and optionally scrubs runtime secret values before persisting messages
 * to PostgreSQL. Preserves user prompts, assistant replies, reasoning tokens, tool invocations,
 * and tool outputs.
 */
export function sanitizeMessageForDatabase<T extends WebAgentUIMessage>(
  message: T,
  redactor?: SecretRedactor,
): T {
  if (!message || !Array.isArray(message.parts)) {
    return sanitizePostgresJsonValue(message);
  }

  const sanitizedParts = message.parts.map((p) => {
    const part = p as Record<string, unknown>;
    // 1. Sanitize image parts with base64 data URLs
    if (part.type === "image") {
      const img = part.image;
      if (
        typeof img === "string" &&
        (img.startsWith("data:") || img.length > 2048)
      ) {
        return {
          ...part,
          image: "[Media attached - binary omitted from db storage]",
        };
      }
    }

    // 2. Sanitize file or video parts containing large base64 buffers
    if (part.type === "file" || part.type === "video") {
      const data = part.data;
      if (typeof data === "string" && data.length > 512) {
        return {
          ...part,
          data: "[Binary file data omitted from db storage]",
        };
      }
    }

    // 3. Sanitize tool results with massive payloads (> 64 KB)
    const isToolPart =
      part.type === "tool-invocation" ||
      part.type === "tool-result" ||
      part.type === "dynamic-tool" ||
      (typeof part.type === "string" && part.type.startsWith("tool-"));

    if (isToolPart) {
      let updated: Record<string, unknown> | null = null;
      const result = part.result;
      if (typeof result === "string" && result.length > 65_536) {
        updated = {
          ...(updated ?? part),
          result:
            result.slice(0, 65_536) + "\n...[output truncated for db storage]",
        };
      }
      const output = part.output;
      if (typeof output === "string" && output.length > 65_536) {
        updated = {
          ...(updated ?? part),
          output:
            output.slice(0, 65_536) + "\n...[output truncated for db storage]",
        };
      } else if (
        output !== undefined &&
        output !== null &&
        typeof output === "object"
      ) {
        let sanitizedOutput = output as Record<string, unknown>;
        // Unconditionally strip inline base64 image payloads from tool outputs
        // (e.g. read tool `{ kind: "image", image: { data, mediaType, sizeBytes } }`)
        // so repeated image reads never bloat PostgreSQL rows.
        const nestedImage = sanitizedOutput.image;
        if (
          nestedImage &&
          typeof nestedImage === "object" &&
          typeof (nestedImage as Record<string, unknown>).data === "string" &&
          ((nestedImage as Record<string, unknown>).data as string).length > 512
        ) {
          sanitizedOutput = {
            ...sanitizedOutput,
            image: {
              ...(nestedImage as Record<string, unknown>),
              data: "[Image binary omitted from db storage]",
            },
          };
          updated = {
            ...(updated ?? part),
            output: sanitizedOutput,
          };
        }
        try {
          const serialized = JSON.stringify(sanitizedOutput);
          if (serialized.length > 65_536) {
            updated = {
              ...(updated ?? part),
              output: {
                truncated: true,
                preview:
                  serialized.slice(0, 32_768) +
                  "\n...[output truncated for db storage]",
              },
            };
          }
        } catch {
          // Ignore non-serializable values
        }
      }
      if (updated) {
        return updated;
      }
    }

    return part;
  }) as T["parts"];

  const redactedParts =
    redactor && redactor.hasSecrets()
      ? (redactor.redactUnknown(sanitizedParts) as T["parts"])
      : sanitizedParts;

  // Run PostgreSQL NUL / lone-surrogate sanitization AFTER truncation & redaction
  // so string slicing (which can bisect a surrogate pair) and binary tool outputs
  // can never cause JSONB SQLSTATE 22P05 / 22021 insert failures.
  const messageWithSanitizedParts = {
    ...message,
    parts: redactedParts,
  } as T;
  return sanitizePostgresJsonValue(messageWithSanitizedParts);
}

const PG_SQLSTATE_REGEX = /^[0-9A-Z]{5}$/;
const PG_ALWAYS_ENCODING_CODES = new Set(["22P05", "22021"]);
const PG_22P02_ENCODING_HINT_RE =
  /\b(?:json|jsonb|unicode|surrogate|escape|byte sequence|null character)\b/i;

export interface PostgresErrorInfo {
  code?: string;
  detail?: string;
  constraint?: string;
  message?: string;
}

/**
 * Walks the entire `.cause` chain and returns the deepest matching 5-character
 * PostgreSQL SQLSTATE (preferring the actual driver error over any outer wrapper
 * error with an unrelated 5-character code).
 */
export function extractPostgresErrorInfo(error: unknown): PostgresErrorInfo {
  let cursor: unknown = error;
  let deepestSqlState: PostgresErrorInfo | null = null;
  let fallback: PostgresErrorInfo | null = null;

  for (
    let depth = 0;
    depth < 10 && cursor && typeof cursor === "object";
    depth++
  ) {
    const rec = cursor as {
      code?: unknown;
      errno?: unknown;
      detail?: unknown;
      constraint?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    const code =
      typeof rec.code === "string"
        ? rec.code
        : typeof rec.errno === "string"
          ? rec.errno
          : undefined;
    const info: PostgresErrorInfo = {
      ...(code ? { code } : {}),
      ...(typeof rec.detail === "string" ? { detail: rec.detail } : {}),
      ...(typeof rec.constraint === "string"
        ? { constraint: rec.constraint }
        : {}),
      ...(typeof rec.message === "string" ? { message: rec.message } : {}),
    };

    if (code && PG_SQLSTATE_REGEX.test(code)) {
      deepestSqlState = info;
    } else if (
      !fallback &&
      (code ||
        typeof rec.detail === "string" ||
        typeof rec.constraint === "string")
    ) {
      fallback = info;
    }
    cursor = rec.cause;
  }

  if (deepestSqlState) {
    return deepestSqlState;
  }
  if (fallback) {
    return fallback;
  }
  return error instanceof Error ? { message: error.message } : {};
}

/**
 * Returns true for non-transient PostgreSQL Unicode/JSONB encoding errors:
 * - `22P05` (untranslatable_character, e.g. `\u0000` in JSONB)
 * - `22021` (character_not_in_repertoire)
 * - `22P02` (invalid_text_representation) when the error message/detail
 *   indicates JSON/Unicode/escape/surrogate syntax (so unrelated bad-UUID
 *   `22P02` errors are not misclassified as encoding failures).
 */
export function isPostgresEncodingError(pgInfo: PostgresErrorInfo): boolean {
  if (!pgInfo.code) {
    return false;
  }
  if (PG_ALWAYS_ENCODING_CODES.has(pgInfo.code)) {
    return true;
  }
  if (pgInfo.code === "22P02") {
    const context = `${pgInfo.message ?? ""} ${pgInfo.detail ?? ""}`;
    return PG_22P02_ENCODING_HINT_RE.test(context);
  }
  return false;
}

/**
 * Builds a guaranteed PostgreSQL-safe fallback message when primary JSONB
 * persistence fails with an encoding SQLSTATE. Preserves part types, original
 * tool states (never fabricating completed outputs for unfinished tool calls),
 * unique `toolCallId`s, and scrubbed non-tool parts.
 */
export function buildScrubbedFallbackMessage<T extends WebAgentUIMessage>(
  message: T,
): T {
  const preSanitized = sanitizeMessageForDatabase(message);
  const rawParts = Array.isArray(preSanitized.parts) ? preSanitized.parts : [];
  const safeParts: unknown[] = [];

  for (let index = 0; index < rawParts.length; index++) {
    const raw = rawParts[index];
    if (!raw || typeof raw !== "object") {
      continue;
    }
    const part = raw as Record<string, unknown>;
    const rawType = typeof part.type === "string" ? part.type : "";
    const safeType = stripPostgresUnsafeUnicode(rawType).trim();
    if (!safeType) {
      continue;
    }

    if (safeType === "text" && typeof part.text === "string") {
      safeParts.push({
        type: "text",
        text: stripPostgresUnsafeUnicode(part.text),
      });
      continue;
    }

    if (safeType === "reasoning" && typeof part.text === "string") {
      safeParts.push({
        type: "reasoning",
        text: stripPostgresUnsafeUnicode(part.text),
      });
      continue;
    }

    if (safeType.startsWith("tool-") || safeType === "dynamic-tool") {
      const cleanedCallId =
        typeof part.toolCallId === "string"
          ? stripPostgresUnsafeUnicode(part.toolCallId).trim()
          : "";
      const toolCallId =
        cleanedCallId.length > 0
          ? cleanedCallId
          : `scrubbed-tool-call-${index}`;
      const rawState =
        typeof part.state === "string"
          ? stripPostgresUnsafeUnicode(part.state).trim()
          : "input-available";
      const safeState = rawState.length > 0 ? rawState : "input-available";

      const baseToolPart: Record<string, unknown> = {
        type: safeType,
        toolCallId,
        state: safeState,
        input: {},
      };
      if (typeof part.toolName === "string") {
        baseToolPart.toolName = stripPostgresUnsafeUnicode(part.toolName);
      } else if (safeType === "dynamic-tool") {
        // Dynamic-tool UI parts require a string toolName.
        baseToolPart.toolName = "unknown-tool";
      }
      if (safeState === "output-error") {
        baseToolPart.errorText =
          "[Tool error omitted due to unsupported encoding]";
      } else if (safeState === "output-available") {
        baseToolPart.output =
          "[Tool payload omitted due to unsupported encoding]";
      }
      safeParts.push(baseToolPart);
      continue;
    }

    // Preserve other part types (step-start, file, image, data-*, etc.) with all
    // nested strings and keys scrubbed instead of collapsing them.
    const scrubbedPart = sanitizePostgresJsonValue(part);
    safeParts.push({
      ...scrubbedPart,
      type: safeType,
    });
  }

  return sanitizePostgresJsonValue({
    ...preSanitized,
    id: stripPostgresUnsafeUnicode(preSanitized.id),
    role: preSanitized.role,
    parts: safeParts as T["parts"],
  } as T);
}
