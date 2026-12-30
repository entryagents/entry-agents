import type { StepResult, ToolSet } from "ai";
import { enrichUsageWithProviderCache } from "./usage-extract";

/** The SDK's DefaultStepResult owns its metadata, but exposes toolCalls and
 * toolResults as prototype getters. Keep a small explicit projection of the
 * fields consumed by cost accounting and the bounded finish diagnostic.
 * Never spread the SDK instance and then read its accessors from that copy. */
export function projectSdkStepReceipt<Tools extends ToolSet>(
  step: StepResult<Tools>,
) {
  const toolCalls = readToolParts(step, "toolCalls", "tool-call");
  const toolResults = readToolParts(step, "toolResults", "tool-result");
  return {
    stepNumber: step.stepNumber,
    model: step.model,
    finishReason: step.finishReason,
    rawFinishReason: step.rawFinishReason,
    usage:
      enrichUsageWithProviderCache(step.usage, step.providerMetadata) ??
      step.usage,
    providerMetadata: step.providerMetadata,
    warnings: step.warnings,
    content: step.content,
    response: step.response,
    toolCalls,
    toolResults,
    toolCallNames: toolCalls?.flatMap((call) => {
      const name = readObjectField(call, "toolName");
      return typeof name === "string" ? [name] : [];
    }),
  };
}

const finishReasons = new Set([
  "stop",
  "length",
  "content-filter",
  "tool-calls",
  "error",
  "other",
]);

/** Reject a malformed required receipt envelope before final accounting.
 * Missing optional tool lists have separate recovery below; usage may have
 * unreported token fields, but it must be an SDK usage object. */
export function isSdkStepReceiptCollection(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every((step) => {
      const stepNumber = readObjectField(step, "stepNumber");
      const finishReason = readObjectField(step, "finishReason");
      const usage = readObjectField(step, "usage");
      return (
        typeof stepNumber === "number" &&
        Number.isSafeInteger(stepNumber) &&
        stepNumber >= 0 &&
        typeof finishReason === "string" &&
        finishReasons.has(finishReason) &&
        typeof usage === "object" &&
        usage !== null &&
        !Array.isArray(usage)
      );
    })
  );
}

function readObjectField(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** Some legacy/plain SDK-like receipts may omit a tool array. Its content
 * can still provide evidence of calls/results, but missing both is unknown,
 * not proof that no tool was used. The UI may retain live observed names. */
function readToolParts(
  step: unknown,
  field: "toolCalls" | "toolResults",
  contentType: "tool-call" | "tool-result",
): unknown[] | undefined {
  const direct = readObjectField(step, field);
  if (Array.isArray(direct)) return direct;
  const content = readObjectField(step, "content");
  return Array.isArray(content)
    ? content.filter((part) => readObjectField(part, "type") === contentType)
    : undefined;
}

/** Opaque versioned observations from the operator-managed Gateway only.
 * They identify the committed route, not vendor checkpoint, cache reuse,
 * task quality or successful billing. Never retain the response header map. */
export type GatewayRouteEvidence = {
  routeIdentity: string;
  revision: string;
  tariffIdentity: string;
};

export function readManagedGatewayRouteEvidence(
  headers: Record<string, string> | undefined,
  managedGateway: boolean,
): GatewayRouteEvidence | undefined {
  if (!managedGateway || !headers) return undefined;
  const routeIdentity = headers["x-gateway-route-identity"];
  const revision = headers["x-gateway-route-revision"];
  const tariffIdentity = headers["x-gateway-tariff-identity"];
  const valid = (value: unknown, prefix: string): value is string =>
    typeof value === "string" &&
    value.length === prefix.length + 64 &&
    value.startsWith(prefix) &&
    /^[a-f0-9]{64}$/.test(value.slice(prefix.length));
  if (
    !valid(routeIdentity, "gre1_route_") ||
    !valid(revision, "gre1_rev_") ||
    !valid(tariffIdentity, "gre1_tariff_")
  )
    return undefined;
  return { routeIdentity, revision, tariffIdentity };
}
