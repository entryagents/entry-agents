/**
 * Offline architecture evaluation only. NOT imported by the runtime.
 * The input is a fabricated, complete, trusted journal slice; no provider
 * projection is sent anywhere. Measurements are serialized UTF-8 bytes,
 * not model tokens, cache hits, costs or evidence of model quality.
 */
import { createHash } from "node:crypto";
import { modelMessageSchema, type ModelMessage } from "ai";
import { normalizeToolMessagePairs } from "@entry-agents/agent/tool-message-pairing";

type Scope = { tenantId: string; chatId: string };
type EventBase = Scope & { seq: number; sourceUiMessageId?: string };
export type MissionFact =
  | {
      kind:
        | "goal"
        | "constraint"
        | "decision"
        | "open-task"
        | "unresolved-error"
        | "next-action";
      text: string;
    }
  | { kind: "workspace"; branch: string; workspaceGeneration: string }
  | { kind: "file-change"; path: string; sha256: string }
  | {
      kind: "test-receipt";
      command: string;
      outcome: "passed" | "failed";
      evidenceSha256: string;
    };
export type SourceEvent =
  | (EventBase & {
      kind: "message";
      message: ModelMessage;
      encoding: "portable" | "provider-bound";
      // Producer must mark unresolved instructions/effects; never infer that
      // a command is safe to abandon from age or model prose.
      requiredExact?: true;
    })
  | (EventBase & { kind: "mission"; fact: MissionFact });

type SourceRef = Scope & { seq: number; checksum: string };
type SourcedEvidence =
  | { source: SourceRef; fact: MissionFact }
  | {
      source: SourceRef;
      fact: { kind: "exact-user-request"; message: ModelMessage };
    };

type SourceFence = Scope & {
  generation: number;
  through: number;
  sourceChecksum: string;
  protocol: string;
  prefixConfigHash: string;
};
type CompileInput = {
  events: SourceEvent[];
  current: SourceFence;
  prefixConfig: string;
  targetProtocol: string;
  // Explicitly completed, trusted prefix watermark, never inferred.
  completedThrough: number;
  recentMessages: number;
  maxProjectionBytes: number;
};

export type ContextCandidate = {
  prior: SourceFence;
  generation: number;
  policyVersion: 1;
  coveredThrough: number;
  exactTailStart: number;
  protocol: string;
  prefixConfigHash: string;
  omittedSourceRefs: SourceRef[];
  projectionJson: string;
  projectionChecksum: string;
  beforeBytes: number;
  projectionBytes: number;
};

type RejectReason =
  | "invalid-source"
  | "stale-source"
  | "prefix-changed"
  | "provider-bound"
  | "unsettled-tool-block"
  | "invalid-plan"
  | "not-smaller"
  | "over-budget";

type CompileResult =
  | { ok: true; candidate: ContextCandidate }
  | { ok: false; reason: RejectReason };

const hex = /^[a-f0-9]{64}$/;
const MAX_EVENTS = 10_000;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_PREFIX_BYTES = MAX_SOURCE_BYTES;
const MAX_RECEIPT_BYTES = 4 * MAX_SOURCE_BYTES;
const MAX_JSON_NODES = 500_000;
const MAX_PROTOCOL_LENGTH = 128;
const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const digest = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");
const json = (value: unknown) => JSON.stringify(value);

type JsonBudget = { bytes: number; nodes: number };
const jsonBudget = (bytes: number): JsonBudget => ({
  bytes,
  nodes: MAX_JSON_NODES,
});

function chargeBytes(budget: JsonBudget, amount: number): boolean {
  budget.bytes -= amount;
  return budget.bytes >= 0;
}

/** Count the exact JSON UTF-8 representation without allocating an encoded
 * copy. A lone surrogate escapes to six ASCII bytes in well-formed JSON. */
function chargeString(
  value: string,
  budget: JsonBudget,
  requireWellFormed = false,
): boolean {
  if (value.length + 2 > budget.bytes) return false;
  let size = 2;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      code === 34 ||
      code === 92 ||
      code === 8 ||
      code === 9 ||
      code === 10 ||
      code === 12 ||
      code === 13
    )
      size += 2;
    else if (code < 32) size += 6;
    else if (code <= 0x7f) size++;
    else if (code <= 0x7ff) size += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        size += 4;
        i++;
      } else {
        if (requireWellFormed) return false;
        size += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      if (requireWellFormed) return false;
      size += 6;
    } else size += 3;
    if (size > budget.bytes) return false;
  }
  return chargeBytes(budget, size);
}

/** This offline journal stores ordinary JSON trees, not SDK runtime
 * objects. Reject aliases as well as cycles: a shared object DAG could
 * expand exponentially under serialization before a byte cap is checked.
 * The aggregate node/encoded-byte budgets are charged before schema parsing
 * or normalization; this is not a parser for untrusted JS Proxy objects. */
function isExactJson(
  value: unknown,
  budget: JsonBudget,
  seen = new Set<object>(),
  depth = 0,
): boolean {
  if (depth > 128 || --budget.nodes < 0) return false;
  if (value === null) return chargeBytes(budget, 4);
  if (typeof value === "string") return chargeString(value, budget);
  if (typeof value === "boolean") return chargeBytes(budget, value ? 4 : 5);
  if (typeof value === "number")
    return (
      Number.isFinite(value) &&
      !Object.is(value, -0) &&
      chargeBytes(budget, json(value).length)
    );
  if (typeof value !== "object" || seen.has(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  const array = Array.isArray(value);
  if (
    array
      ? prototype !== Array.prototype
      : prototype !== Object.prototype && prototype !== null
  )
    return false;
  if (array && value.length > budget.nodes) return false;
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) return false;
  const count = array ? keys.length - 1 : keys.length;
  if (count > budget.nodes || !chargeBytes(budget, 2 + Math.max(0, count - 1)))
    return false;
  seen.add(value);
  for (const key of keys) {
    if (array && key === "length") continue;
    if (typeof key !== "string") return false;
    if (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length))
      return false;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (
      !desc?.enumerable ||
      !("value" in desc) ||
      (!array && (!chargeString(key, budget) || !chargeBytes(budget, 1))) ||
      !isExactJson(desc.value, budget, seen, depth + 1)
    )
      return false;
  }
  return true;
}

/** Shadow UI journal identity uses the same bounded exact JSON contract. */
export function exactJournalJsonDigest(value: unknown): string | undefined {
  try {
    if (isExactJson(value, jsonBudget(MAX_SOURCE_BYTES)))
      return digest(json(value));
  } catch {
    // A non-representable source is not an authoritative receipt.
  }
  return undefined;
}

function boundedPrefix(value: unknown): value is string {
  return (
    typeof value === "string" &&
    chargeString(value, jsonBudget(MAX_PREFIX_BYTES), true)
  );
}

function boundedProtocol(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_PROTOCOL_LENGTH
  );
}

function scopeMatches(a: Scope, b: Scope) {
  return a.tenantId === b.tenantId && a.chatId === b.chatId;
}

function ref(event: SourceEvent): SourceRef {
  return {
    tenantId: event.tenantId,
    chatId: event.chatId,
    seq: event.seq,
    checksum: digest(json(event)),
  };
}

function validFact(fact: MissionFact): boolean {
  switch (fact.kind) {
    case "goal":
    case "constraint":
    case "decision":
    case "open-task":
    case "unresolved-error":
    case "next-action":
      return typeof fact.text === "string" && fact.text.trim().length > 0;
    case "workspace":
      return Boolean(fact.branch && fact.workspaceGeneration);
    case "file-change":
      return Boolean(fact.path && hex.test(fact.sha256));
    case "test-receipt":
      return Boolean(
        fact.command &&
        ["passed", "failed"].includes(fact.outcome) &&
        hex.test(fact.evidenceSha256),
      );
    default:
      return false;
  }
}

/** Captures the exact fixture source bytes, not a JSONB reconstruction or
 * an authorization credential. Complete stream must begin at 1 with no gaps. */
export function sourceFence(
  scope: Scope,
  generation: number,
  protocol: string,
  prefixConfig: string,
  events: SourceEvent[],
): SourceFence | undefined {
  if (
    !scope.tenantId ||
    !scope.chatId ||
    !boundedProtocol(protocol) ||
    !Number.isSafeInteger(generation) ||
    generation < 0 ||
    generation >= Number.MAX_SAFE_INTEGER ||
    !Array.isArray(events) ||
    !events.length ||
    events.length > MAX_EVENTS ||
    !boundedPrefix(prefixConfig)
  )
    return undefined;
  try {
    if (!isExactJson(events, jsonBudget(MAX_SOURCE_BYTES))) return undefined;
    let size = 0;
    const hash = createHash("sha256");
    for (let i = 0; i < events.length; i++) {
      const event = events[i]!;
      if (event.seq !== i + 1 || !scopeMatches(event, scope)) return undefined;
      if (event.kind === "mission" && !validFact(event.fact)) return undefined;
      if (event.kind !== "mission" && event.kind !== "message")
        return undefined;
      if (
        event.kind === "message" &&
        (!modelMessageSchema.safeParse(event.message).success ||
          !["portable", "provider-bound"].includes(event.encoding))
      )
        return undefined;

      // Validate against the installed SDK schema, but hash and preserve the
      // original bytes. Zod may strip unknown fields from its parsed value.
      const encoded = json(event);
      size += bytes(encoded);
      if (size > MAX_SOURCE_BYTES) return undefined;
      // Frame boundaries remove concatenation ambiguity.
      hash.update(`${bytes(encoded)}:${encoded}`, "utf8");
    }
    return {
      tenantId: scope.tenantId,
      chatId: scope.chatId,
      generation,
      protocol,
      through: events.length,
      sourceChecksum: hash.digest("hex"),
      prefixConfigHash: digest(prefixConfig),
    };
  } catch {
    return undefined;
  }
}

function sameFence(a: SourceFence, b: SourceFence) {
  return (
    scopeMatches(a, b) &&
    a.generation === b.generation &&
    a.through === b.through &&
    a.sourceChecksum === b.sourceChecksum &&
    a.protocol === b.protocol &&
    a.prefixConfigHash === b.prefixConfigHash
  );
}

/** A portable marker alone is insufficient when recognizable provider-only
 * metadata remains. This is deliberately conservative, not an adapter that
 * certifies arbitrary model schemas or opaque future provider formats. */
function hasProviderSpecificData(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(hasProviderSpecificData);
  return Object.entries(value).some(
    ([key, item]) =>
      (key === "providerExecuted" && item === true) ||
      ((key === "providerOptions" || key === "providerMetadata") &&
        item != null) ||
      hasProviderSpecificData(item),
  );
}

/** The legacy native-provider normalizer can preserve providerExecuted calls
 * without a visible result. That flag alone is not a completion receipt. */
function hasUnsettledProviderCall(messages: ModelMessage[]): boolean {
  for (let i = 0; i < messages.length; i++) {
    const assistant = messages[i]!;
    if (assistant.role !== "assistant" || !Array.isArray(assistant.content))
      continue;
    const resultsByCall = new Map<string, Set<string>>();
    const remember = (part: { toolCallId: string; toolName: string }) => {
      let names = resultsByCall.get(part.toolCallId);
      if (!names) {
        names = new Set<string>();
        resultsByCall.set(part.toolCallId, names);
      }
      names.add(part.toolName);
    };
    for (const part of assistant.content)
      if (part.type === "tool-result") remember(part);
    for (let j = i + 1; j < messages.length; j++) {
      const message = messages[j]!;
      if (message.role !== "tool") break;
      for (const part of message.content)
        if (part.type === "tool-result") remember(part);
    }
    for (const part of assistant.content) {
      if (part.type !== "tool-call" || !part.providerExecuted) continue;
      if (!resultsByCall.get(part.toolCallId)?.has(part.toolName)) return true;
    }
  }
  return false;
}

export function compileContextCandidate(input: CompileInput): CompileResult {
  const {
    current,
    events,
    prefixConfig,
    targetProtocol,
    completedThrough,
    recentMessages,
    maxProjectionBytes,
  } = input;
  if (!boundedPrefix(prefixConfig))
    return { ok: false, reason: "invalid-source" };
  if (digest(prefixConfig) !== current.prefixConfigHash)
    return { ok: false, reason: "prefix-changed" };
  const observed = sourceFence(
    current,
    current.generation,
    current.protocol,
    prefixConfig,
    events,
  );
  if (!observed) return { ok: false, reason: "invalid-source" };
  if (!sameFence(observed, current))
    return { ok: false, reason: "stale-source" };
  if (
    !boundedProtocol(targetProtocol) ||
    !Number.isSafeInteger(completedThrough) ||
    completedThrough < 0 ||
    completedThrough > current.through ||
    !Number.isSafeInteger(recentMessages) ||
    recentMessages < 1 ||
    !Number.isSafeInteger(maxProjectionBytes) ||
    maxProjectionBytes < 1
  )
    return { ok: false, reason: "invalid-plan" };

  const messages = events.filter(
    (event): event is Extract<SourceEvent, { kind: "message" }> =>
      event.kind === "message",
  );
  const original = messages.map((event) => event.message);
  if (!original.length) return { ok: false, reason: "invalid-source" };
  if (
    targetProtocol !== current.protocol &&
    messages.some(
      (event) =>
        event.encoding !== "portable" || hasProviderSpecificData(event.message),
    )
  )
    return { ok: false, reason: "provider-bound" };

  // Use existing Entry pairing logic as a validation oracle, not a destructive
  // repair. If the legacy normalizer would drop a call/result/approval, refuse
  // a new generation and leave the old projection and journal untouched.
  const options = { openAICompatible: targetProtocol === "openai.chat" };
  if (
    normalizeToolMessagePairs(original, options) !== original ||
    hasUnsettledProviderCall(original)
  )
    return { ok: false, reason: "unsettled-tool-block" };

  let start = Math.max(0, messages.length - recentMessages);
  // Keep all messages beyond the trusted completed watermark and explicitly
  // pending events verbatim. System messages are never treated as evidence.
  const protectedStart = messages.findIndex(
    (event) =>
      event.seq > completedThrough ||
      event.requiredExact ||
      event.message.role === "system",
  );
  if (protectedStart >= 0) start = Math.min(start, protectedStart);
  // Preserve the newest request and consecutive steering verbatim.
  let latestUser = messages.findLastIndex(
    (event) => event.message.role === "user",
  );
  if (latestUser >= 0) {
    while (latestUser > 0 && messages[latestUser - 1]!.message.role === "user")
      latestUser--;
    start = Math.min(start, latestUser);
  }
  // Move the cut backward to include a complete parallel call/result block.
  while (start > 0 && messages[start]?.message.role === "tool") start--;
  const tail = original.slice(start);
  if (normalizeToolMessagePairs(tail, options) !== tail)
    return { ok: false, reason: "unsettled-tool-block" };

  const prefix = messages.slice(0, start);
  const facts: SourcedEvidence[] = events.flatMap((event) =>
    event.kind === "mission" ? [{ source: ref(event), fact: event.fact }] : [],
  );
  const evidence: SourcedEvidence[] = [
    ...facts,
    ...prefix.flatMap((event): SourcedEvidence[] =>
      event.message.role === "user"
        ? [
            {
              source: ref(event),
              fact: { kind: "exact-user-request", message: event.message },
            },
          ]
        : [],
    ),
  ].sort((a, b) => a.source.seq - b.source.seq);
  // Both sizes use the same serialization and scope. Evidence is a typed
  // data field, never an instruction/system-role injection. No summarizer.
  const payload = (
    protocol: string,
    mission: SourcedEvidence[],
    exactTail: ModelMessage[],
  ) => json({ version: 1, protocol, prefixConfig, mission, exactTail });
  const beforeBytes = bytes(payload(current.protocol, facts, original));
  const projectionJson = payload(targetProtocol, evidence, tail);
  const projectionBytes = bytes(projectionJson);
  if (!prefix.length || projectionBytes >= beforeBytes)
    return { ok: false, reason: "not-smaller" };
  if (projectionBytes > maxProjectionBytes)
    return { ok: false, reason: "over-budget" };
  return {
    ok: true,
    candidate: {
      prior: { ...current },
      generation: current.generation + 1,
      policyVersion: 1,
      coveredThrough: current.through,
      exactTailStart: messages[start]!.seq,
      protocol: targetProtocol,
      prefixConfigHash: current.prefixConfigHash,
      omittedSourceRefs: prefix.map(ref),
      projectionJson,
      projectionChecksum: digest(projectionJson),
      beforeBytes,
      projectionBytes,
    },
  };
}

/** Pure CAS simulation. A malformed receipt is never re-read after proving
 * equality; the only successful value is the independently recomputed one. */
function verifiedCandidate(
  input: CompileInput,
  offered: unknown,
): ContextCandidate | undefined {
  try {
    if (!offered || !isExactJson(offered, jsonBudget(MAX_RECEIPT_BYTES)))
      return undefined;
    const recomputed = compileContextCandidate(input);
    if (
      recomputed.ok &&
      isExactJson(recomputed.candidate, jsonBudget(MAX_RECEIPT_BYTES)) &&
      json(recomputed.candidate) === json(offered)
    )
      return recomputed.candidate;
  } catch {
    // No fallback to receipt bytes.
  }
  return undefined;
}

export function validateActivation(
  input: CompileInput,
  candidate: ContextCandidate,
): boolean {
  return verifiedCandidate(input, candidate) !== undefined;
}

/** Offline recovery selection. The caller must load the complete authoritative
 * journal and current source fence independently of the offered candidate.
 * Missing, corrupt or stale projections never justify a shorter summary.
 */
export function recoverContextProjection(
  input: CompileInput,
  offered?: unknown,
):
  | { kind: "candidate"; projectionJson: string; checksum: string }
  | { kind: "exact-replay"; projectionJson: string; checksum: string }
  | {
      kind: "blocked";
      reason: Exclude<RejectReason, "not-smaller">;
    } {
  const { current, events, prefixConfig, targetProtocol, maxProjectionBytes } =
    input;
  if (!boundedPrefix(prefixConfig))
    return { kind: "blocked", reason: "invalid-source" };
  if (digest(prefixConfig) !== current.prefixConfigHash)
    return { kind: "blocked", reason: "prefix-changed" };
  const observed = sourceFence(
    current,
    current.generation,
    current.protocol,
    prefixConfig,
    events,
  );
  if (!observed) return { kind: "blocked", reason: "invalid-source" };
  if (!sameFence(current, observed))
    return { kind: "blocked", reason: "stale-source" };
  if (
    !boundedProtocol(targetProtocol) ||
    !Number.isSafeInteger(maxProjectionBytes) ||
    maxProjectionBytes < 1
  )
    return { kind: "blocked", reason: "invalid-plan" };
  // Recover from the independently verified source, not offered receipt
  // fields. A malformed accessor cannot be read after successful validation.
  const candidate = verifiedCandidate(input, offered);
  if (candidate) {
    return {
      kind: "candidate",
      projectionJson: candidate.projectionJson,
      checksum: candidate.projectionChecksum,
    };
  }
  const messageEvents = events.filter(
    (event): event is Extract<SourceEvent, { kind: "message" }> =>
      event.kind === "message",
  );
  const exactTail = messageEvents.map((event) => event.message);
  if (!exactTail.length) return { kind: "blocked", reason: "invalid-source" };
  if (
    targetProtocol !== current.protocol &&
    messageEvents.some(
      (event) =>
        event.encoding !== "portable" || hasProviderSpecificData(event.message),
    )
  )
    return { kind: "blocked", reason: "provider-bound" };
  const options = { openAICompatible: targetProtocol === "openai.chat" };
  if (
    normalizeToolMessagePairs(exactTail, options) !== exactTail ||
    hasUnsettledProviderCall(exactTail)
  )
    return { kind: "blocked", reason: "unsettled-tool-block" };
  const mission = events.flatMap((event) =>
    event.kind === "mission" ? [{ source: ref(event), fact: event.fact }] : [],
  );
  const projectionJson = json({
    version: 1,
    protocol: targetProtocol,
    prefixConfig,
    mission,
    exactTail,
  });
  if (bytes(projectionJson) > maxProjectionBytes)
    return { kind: "blocked", reason: "over-budget" };
  return {
    kind: "exact-replay",
    projectionJson,
    checksum: digest(projectionJson),
  };
}
