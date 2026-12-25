import type { ModelMessage } from "ai";
import { effectiveCompactionHistory } from "./continuation";

// Keep workflow start/step arguments small. Larger projections still use
// normal history reconstruction; a durable text-backed store can replace
// this transport in a later migration without changing the validation rules.
export const MAX_HANDOFF_PROJECTION_BYTES = 512 * 1024;
const MAX_MANIFEST_SOURCE_CHARS = 8 * 1024 * 1024;

type UiHistoryMessage = {
  id: string;
  role: string;
  parts: unknown;
  metadata?: { isCompactionNotice?: boolean };
};

export type ContinuationModelProjection = {
  version: 2;
  contextFingerprint: string;
  assistantId: string;
  history: Array<{ id: string; role: string; fingerprint?: string }>;
  modelMessages: ModelMessage[];
};

function stableJson(value: unknown): string {
  // Sorting keys for comparison only: JSONB can reorder object properties.
  // Never reorder the provider projection, which may affect prefix caching.
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return item;
    }
    return Object.fromEntries(
      Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
}

function fingerprint(text: string): string {
  // A deterministic non-security fingerprint for accidental edits/rewinds.
  // Two independent 32-bit hashes also keep the handoff manifest bounded.
  let a = 2166136261;
  let b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 16777619);
    b = Math.imul(b ^ c, 1597334677);
  }
  return `${text.length}:${(a >>> 0).toString(16)}:${(b >>> 0).toString(16)}`;
}

function manifest(messages: UiHistoryMessage[]) {
  const result: ContinuationModelProjection["history"] = [];
  let sourceChars = 0;
  try {
    for (const message of effectiveCompactionHistory(messages)) {
      const stable = stableJson(message.parts) ?? "null";
      sourceChars += stable.length;
      // Avoid making an expensive additional pass through truly enormous
      // old transcripts inside the workflow VM. Fall back to reconstruction.
      if (sourceChars > MAX_MANIFEST_SOURCE_CHARS) return undefined;
      result.push({
        id: message.id,
        role: message.role,
        fingerprint: fingerprint(stable),
      });
    }
  } catch {
    return undefined;
  }
  return result;
}

export function makeContinuationModelProjection(params: {
  modelMessages: ModelMessage[];
  history: UiHistoryMessage[];
  assistant: UiHistoryMessage;
  contextFingerprint?: string;
}): ContinuationModelProjection | undefined {
  if (
    !params.modelMessages.length ||
    params.assistant.role !== "assistant" ||
    !/^[a-f0-9]{64}$/.test(params.contextFingerprint ?? "")
  ) {
    return undefined;
  }
  try {
    if (
      new TextEncoder().encode(JSON.stringify(params.modelMessages))
        .byteLength > MAX_HANDOFF_PROJECTION_BYTES
    )
      return undefined;
  } catch {
    return undefined;
  }
  const assistantId = params.assistant.id;
  if (
    params.history.some((m) => m.id === assistantId && m.role !== "assistant")
  ) {
    return undefined;
  }
  const known = params.history.map((m) =>
    m.id === assistantId ? params.assistant : m,
  );
  if (!known.some((m) => m.id === assistantId)) {
    known.push(params.assistant);
  }
  const expected = manifest(known);
  if (!expected) return undefined;
  const candidate: ContinuationModelProjection = {
    version: 2,
    contextFingerprint: params.contextFingerprint!,
    assistantId,
    history: expected,
    modelMessages: params.modelMessages,
  };
  try {
    const json = JSON.stringify(candidate);
    if (
      new TextEncoder().encode(json).byteLength > MAX_HANDOFF_PROJECTION_BYTES
    ) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return candidate;
}

export function restoreContinuationModelProjection(params: {
  projection?: ContinuationModelProjection;
  history: UiHistoryMessage[];
  assistantId?: string;
}): ModelMessage[] | undefined {
  const projection = params.projection;
  if (
    !projection ||
    projection.version !== 2 ||
    !/^[a-f0-9]{64}$/.test(projection.contextFingerprint ?? "") ||
    projection.assistantId !== params.assistantId ||
    projection.modelMessages.length === 0
  ) {
    return undefined;
  }
  const expected = manifest(params.history);
  if (
    !expected ||
    expected.length !== projection.history.length ||
    expected.some((message, i) => {
      const previous = projection.history[i];
      return (
        !previous ||
        message.id !== previous.id ||
        message.role !== previous.role ||
        message.fingerprint !== previous.fingerprint
      );
    })
  ) {
    // Another user prompt, a rewind/edit, or a missing assistant row means
    // this projection is no longer complete. Reconstruct instead.
    return undefined;
  }
  return projection.modelMessages;
}
