/** Staged, offline adapter only. No runtime import, database, tool or model calls.
 * Captures a narrow synthetic UI history using the installed AI SDK converter.
 * Never reconstruct a journal from an already compacted or incomplete turn.
 */
import { convertToModelMessages, type ModelMessage, type UIMessage } from "ai";
import { withoutUndefined } from "../../../app/workflows/serialization";
import { MAX_HANDOFF_PROJECTION_BYTES } from "../model-projection";
import {
  exactJournalJsonDigest,
  recoverContextProjection,
  sourceFence,
  type SourceEvent,
} from "./context-generation";

type Fence = NonNullable<ReturnType<typeof sourceFence>>;
type Capture = {
  authority: { uiHistoryDigest: string; source: Fence };
  events: SourceEvent[];
};
export type ShadowAuthority = Capture["authority"];
type CaptureInput = {
  history: UIMessage[];
  tenantId: string;
  chatId: string;
  generation: number;
  protocol: string;
  prefixConfig: string;
};

export const MAX_SHADOW_UI_ROWS = 1_000;
export const MAX_SHADOW_UI_PARTS = 10_000;
export const MAX_SHADOW_MODEL_EVENTS = 10_000;

const validId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;
const onlyKeys = (value: object, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));
const toolName = (part: UIMessage["parts"][number]) =>
  part.type === "dynamic-tool" ? part.toolName : part.type.slice(5);

/** Compare the effect/text content actually emitted by the pinned SDK against
 * the supported UI parts. A full-vs-per-row SDK comparison alone cannot
 * detect a part silently dropped by both conversions. */
function matchesRow(row: UIMessage, converted: ModelMessage[]): boolean {
  const exact = (a: unknown, b: unknown) => {
    const hash = exactJournalJsonDigest(a);
    return hash !== undefined && hash === exactJournalJsonDigest(b);
  };
  const text = row.parts.flatMap((part) =>
    part.type === "text" ? [{ type: "text", text: part.text }] : [],
  );
  if (row.role === "system")
    return exact(converted, [
      { role: "system", content: text.map((part) => part.text).join("") },
    ]);
  if (row.role === "user")
    return exact(converted, [{ role: "user", content: text }]);
  const expectedAssistant: unknown[] = [];
  const expectedTools: unknown[] = [];
  for (const part of row.parts) {
    if (part.type === "text" || part.type === "reasoning")
      expectedAssistant.push({ type: part.type, text: part.text });
    else if (part.type === "step-start") continue;
    else if (
      (part.type === "dynamic-tool" || part.type.startsWith("tool-")) &&
      "toolCallId" in part &&
      "state" in part
    ) {
      const name = toolName(part);
      expectedAssistant.push({
        type: "tool-call",
        toolCallId: part.toolCallId,
        toolName: name,
        input: part.input,
        ...(part.providerExecuted === false ? { providerExecuted: false } : {}),
      });
      const output =
        part.state === "output-error"
          ? { type: "error-text", value: part.errorText }
          : part.state === "output-available"
            ? {
                type: typeof part.output === "string" ? "text" : "json",
                value: part.output,
              }
            : undefined;
      if (!output) return false;
      expectedTools.push({
        type: "tool-result",
        toolCallId: part.toolCallId,
        toolName: name,
        output,
      });
    } else return false;
  }
  if (
    converted.some(
      (message) => message.role !== "assistant" && message.role !== "tool",
    )
  )
    return false;
  const actualAssistant = converted.flatMap((message) =>
    message.role === "assistant"
      ? Array.isArray(message.content)
        ? message.content
        : []
      : [],
  );
  const actualTools = converted.flatMap((message) =>
    message.role === "tool" ? message.content : [],
  );
  return (
    exact(expectedAssistant, actualAssistant) &&
    exact(expectedTools, actualTools)
  );
}

/** Only represent the subset whose exact conversion is proven. No image
 * rewriting, custom tools, data parts, synthetic notices or incomplete calls.
 * A later actual journal writer must record all effects and typed artifacts.
 */
export async function captureShadowContinuation(
  input: CaptureInput,
): Promise<Capture | undefined> {
  try {
    // Immutable scalar authority and detached data before the first SDK await.
    const { tenantId, chatId, generation, protocol, prefixConfig } = input;
    const scope = { tenantId, chatId };
    if (
      !validId(tenantId) ||
      !validId(chatId) ||
      !Number.isSafeInteger(generation) ||
      generation < 0 ||
      typeof protocol !== "string" ||
      typeof prefixConfig !== "string"
    )
      return undefined;
    const sourceHistory = input.history;
    if (
      !Array.isArray(sourceHistory) ||
      !sourceHistory.length ||
      sourceHistory.length > MAX_SHADOW_UI_ROWS
    )
      return undefined;
    const historyDigest = exactJournalJsonDigest(sourceHistory);
    if (!historyDigest) return undefined;
    const history = structuredClone(sourceHistory);
    const ids = new Set<string>();
    const toolIds = new Set<string>();
    let numParts = 0;
    for (const row of history) {
      if (
        !validId(row.id) ||
        ids.has(row.id) ||
        !["system", "user", "assistant"].includes(row.role) ||
        !Array.isArray(row.parts) ||
        !row.parts.length ||
        (row.metadata &&
          typeof row.metadata === "object" &&
          "isCompactionNotice" in row.metadata)
      )
        return undefined;
      numParts += row.parts.length;
      if (numParts > MAX_SHADOW_UI_PARTS) return undefined;
      ids.add(row.id);
      for (const [partIndex, part] of row.parts.entries()) {
        if (
          part.type === "text" ||
          (row.role === "assistant" && part.type === "reasoning")
        ) {
          if (
            typeof part.text !== "string" ||
            !onlyKeys(part, ["type", "text", "state"]) ||
            (part.state !== undefined && part.state !== "done")
          )
            return undefined;
          continue;
        }
        if (row.role !== "assistant") return undefined;
        if (part.type === "step-start") {
          if (
            !onlyKeys(part, ["type"]) ||
            partIndex === row.parts.length - 1 ||
            row.parts[partIndex + 1]?.type === "step-start"
          )
            return undefined;
          continue;
        }
        if (part.type === "dynamic-tool" || part.type.startsWith("tool-")) {
          if (
            !onlyKeys(part, [
              "type",
              "toolName",
              "toolCallId",
              "state",
              "input",
              "output",
              "errorText",
              "providerExecuted",
            ]) ||
            !validId(toolName(part)) ||
            (part.type !== "dynamic-tool" && Object.hasOwn(part, "toolName")) ||
            !("state" in part) ||
            (part.state !== "output-available" &&
              part.state !== "output-error") ||
            !("toolCallId" in part) ||
            !validId(part.toolCallId) ||
            toolIds.has(part.toolCallId) ||
            !Object.hasOwn(part, "input") ||
            (part.providerExecuted !== undefined &&
              part.providerExecuted !== false) ||
            (part.state === "output-available" &&
              (!Object.hasOwn(part, "output") ||
                Object.hasOwn(part, "errorText"))) ||
            (part.state === "output-error" &&
              (!("errorText" in part && typeof part.errorText === "string") ||
                Object.hasOwn(part, "output")))
          )
            return undefined;
          toolIds.add(part.toolCallId);
          continue;
        }
        return undefined;
      }
    }
    // Bound the SDK's whole conversion before doing any per-row conversion.
    const full = withoutUndefined(await convertToModelMessages(history));
    if (!full.length || full.length > MAX_SHADOW_MODEL_EVENTS) return undefined;
    const fullDigest = exactJournalJsonDigest(full);
    if (!fullDigest) return undefined;
    const events: SourceEvent[] = [];
    for (const row of history) {
      const converted = withoutUndefined(await convertToModelMessages([row]));
      if (
        !converted.length ||
        events.length + converted.length > MAX_SHADOW_MODEL_EVENTS ||
        !matchesRow(row, converted)
      )
        return undefined;
      for (const message of converted)
        events.push({
          ...scope,
          seq: events.length + 1,
          kind: "message",
          message,
          encoding: "provider-bound",
          sourceUiMessageId: row.id,
        });
    }
    const messages = events.flatMap((event) =>
      event.kind === "message" ? [event.message] : [],
    );
    if (fullDigest !== exactJournalJsonDigest(messages)) return undefined;
    const source = sourceFence(
      scope,
      generation,
      protocol,
      prefixConfig,
      events,
    );
    if (!source) return undefined;
    // Reject a caller mutation rather than certify a stale captured generation.
    if (
      input.tenantId !== tenantId ||
      input.chatId !== chatId ||
      input.generation !== generation ||
      input.protocol !== protocol ||
      input.prefixConfig !== prefixConfig ||
      exactJournalJsonDigest(input.history) !== historyDigest
    )
      return undefined;
    return { authority: { uiHistoryDigest: historyDigest, source }, events };
  } catch {
    return undefined;
  }
}

/** Shadow read compares freshly converted history to an independently loaded
 * authoritative fence. A stale receipt does not authorize generation changes.
 * The output is evaluation data only, never a runnable provider request.
 */
export async function readShadowContinuation(input: {
  authority: ShadowAuthority;
  history: UIMessage[];
  prefixConfig: string;
  targetProtocol: string;
  completedThrough: number;
  recentMessages: number;
  maxProjectionBytes: number;
  offered?: unknown;
}): Promise<ReturnType<typeof recoverContextProjection>> {
  const {
    authority: suppliedAuthority,
    history,
    prefixConfig,
    targetProtocol,
    completedThrough,
    recentMessages,
    maxProjectionBytes,
    offered,
  } = input;
  const authorityDigest = exactJournalJsonDigest(suppliedAuthority);
  if (!authorityDigest) return { kind: "blocked", reason: "invalid-source" };
  const authority = structuredClone(suppliedAuthority);
  if (!Number.isSafeInteger(maxProjectionBytes) || maxProjectionBytes < 1)
    return { kind: "blocked", reason: "invalid-plan" };
  const uiDigest = exactJournalJsonDigest(history);
  if (!uiDigest) return { kind: "blocked", reason: "invalid-source" };
  if (uiDigest !== authority.uiHistoryDigest)
    return { kind: "blocked", reason: "stale-source" };
  // Different prefix is handled before capture; source-specific hash is not a
  // substitute for the existing prepared-context fingerprint admission gate.
  const captured = await captureShadowContinuation({
    ...authority.source,
    history,
    prefixConfig,
  });
  if (
    exactJournalJsonDigest(input.authority) !== authorityDigest ||
    exactJournalJsonDigest(input.history) !== uiDigest ||
    input.prefixConfig !== prefixConfig ||
    input.targetProtocol !== targetProtocol ||
    input.completedThrough !== completedThrough ||
    input.recentMessages !== recentMessages ||
    input.maxProjectionBytes !== maxProjectionBytes
  )
    return { kind: "blocked", reason: "stale-source" };
  if (!captured) return { kind: "blocked", reason: "invalid-source" };
  if (captured.authority.uiHistoryDigest !== authority.uiHistoryDigest)
    return { kind: "blocked", reason: "stale-source" };
  return recoverContextProjection(
    {
      events: captured.events,
      current: authority.source,
      prefixConfig,
      targetProtocol,
      completedThrough,
      recentMessages,
      maxProjectionBytes: Math.min(
        maxProjectionBytes,
        MAX_HANDOFF_PROJECTION_BYTES,
      ),
    },
    offered,
  );
}
