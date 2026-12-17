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
export function sanitizePostgresJsonValue<V>(
  value: V,
  seen = new WeakSet<object>(),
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
  if (seen.has(value)) {
    return "[Circular]" as V;
  }

  if (Array.isArray(value)) {
    seen.add(value);
    let changed = false;
    const next: unknown[] = [];
    for (const orig of value) {
      const cleaned = sanitizePostgresJsonValue(orig, seen);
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
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const key of keys) {
    const cleanKey = stripPostgresUnsafeUnicode(key);
    const orig = record[key];
    const cleaned = sanitizePostgresJsonValue(orig, seen);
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
  const pgSafeParts = sanitizePostgresJsonValue(redactedParts);
  const pgSafeMetadata =
    message.metadata !== undefined
      ? sanitizePostgresJsonValue(message.metadata)
      : undefined;

  return {
    ...message,
    parts: pgSafeParts,
    ...(pgSafeMetadata !== undefined ? { metadata: pgSafeMetadata } : {}),
  };
}
