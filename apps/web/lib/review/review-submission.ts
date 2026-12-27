import {
  REVIEW_SUBMISSION_TOOL,
  readReviewSubmissionReceipt,
  validateReviewSubmission,
  type ReviewSubmission,
} from "@entry-agents/agent/review-submission";
import { extractPrReviewPayload } from "./publishable-output";

type Part = Record<string, unknown>;
type Submission = {
  toolCallId: string;
  text: string;
};
type Evaluation =
  | { status: "none" }
  | { status: "invalid" }
  | ({ status: "accepted" } & Submission);

const uiToolType = `tool-${REVIEW_SUBMISSION_TOOL}`;

function record(value: unknown): Part | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Part)
    : null;
}

function terminalParts(parts: readonly unknown[]): Part[] | null {
  const marker = parts.findLastIndex(
    (part) => record(part)?.type === "step-start",
  );
  if (marker < 0) return null;
  return parts
    .slice(marker + 1)
    .map(record)
    .filter((part): part is Part => part !== null);
}

function isTool(part: Part): boolean {
  return (
    typeof part.type === "string" &&
    (part.type.startsWith("tool-") || part.type === "dynamic-tool")
  );
}

function isSubmissionAttempt(part: Part): boolean {
  return (
    part.type === uiToolType ||
    (part.type === "dynamic-tool" && part.toolName === REVIEW_SUBMISSION_TOOL)
  );
}

function canonical(payload: ReviewSubmission): string {
  return `\x60\x60\x60json\n${JSON.stringify(payload)}\n\x60\x60\x60`;
}

function parseReceipt(
  input: unknown,
  output: unknown,
): Submission["text"] | null {
  const submitted = validateReviewSubmission(input);
  const receipt = readReviewSubmissionReceipt(output);
  if (!submitted || !receipt) return null;
  const text = canonical(receipt);
  if (
    canonical(submitted) !== text ||
    !extractPrReviewPayload(text).isStructuredReview
  )
    return null;
  return text;
}

/** Durable/UI receipt projection only. The workflow must additionally prove
 * this exact receipt came from the invocation that just completed. */
export function extractTerminalReviewSubmission(
  parts: readonly unknown[],
): Submission | null {
  const terminal = terminalParts(parts);
  if (!terminal) return null;
  const tools = terminal.filter(isTool);
  if (
    tools.length !== 1 ||
    terminal.some((part) => part.type === "text" && part.state === "streaming")
  )
    return null;
  const [part] = tools;
  if (
    !part ||
    part.type !== uiToolType ||
    part.state !== "output-available" ||
    part.providerExecuted === true ||
    typeof part.toolCallId !== "string" ||
    !part.toolCallId
  )
    return null;
  const text = parseReceipt(part.input, part.output);
  return text ? { toolCallId: part.toolCallId, text } : null;
}

/** AI SDK tool calls/results are independent corroboration of the UI receipt,
 * scoped to the current invocation. Never trust an earlier persisted receipt,
 * arbitrary model text, or a sibling tool call as the terminal submission. */
export function evaluatePrReviewSubmission(params: {
  parts: readonly unknown[];
  previousParts: readonly unknown[];
  responseMessages: readonly unknown[];
  attestations: unknown;
  finishReason: string | null | undefined;
}): Evaluation {
  // Durable workflow results cross a serialization boundary. A present malformed
  // attestation must never fall back to text publication or be treated as absent.
  if (!Array.isArray(params.attestations)) return { status: "invalid" };
  const current = terminalParts(params.parts);
  const modelCalls: Part[] = [];
  const results: Part[] = [];
  for (const message of params.responseMessages) {
    const m = record(message);
    if (!m || !Array.isArray(m.content)) continue;
    for (const item of m.content) {
      const part = record(item);
      if (!part) continue;
      if (m.role === "assistant" && part.type === "tool-call")
        modelCalls.push(part);
      if (m.role === "tool" && part.type === "tool-result") results.push(part);
    }
  }
  const attempted =
    current?.some(isSubmissionAttempt) ||
    [...modelCalls, ...results].some(
      (part) => part.toolName === REVIEW_SUBMISSION_TOOL,
    ) ||
    params.attestations.length > 0;
  if (!attempted) return { status: "none" };

  // The model may emit narration in the same step; it is never part of the
  // selected payload. A length/error/unknown outcome is not a completed action.
  if (params.finishReason !== "tool-calls" && params.finishReason !== "stop")
    return { status: "invalid" };
  const markerCount = (parts: readonly unknown[]) =>
    parts.filter((part) => record(part)?.type === "step-start").length;
  if (
    markerCount(params.parts) <= markerCount(params.previousParts) ||
    params.previousParts.some((part) => {
      const p = record(part);
      return p !== null && isSubmissionAttempt(p);
    }) ||
    modelCalls.length !== 1 ||
    results.length !== 1 ||
    params.attestations.length !== 1
  )
    return { status: "invalid" };
  const receipt = extractTerminalReviewSubmission(params.parts);
  const [call] = modelCalls;
  const [result] = results;
  const attestation = record(params.attestations[0]);
  const attested = validateReviewSubmission(attestation?.payload);
  const output = record(result?.output);
  if (
    !receipt ||
    !call ||
    !result ||
    !attestation ||
    Object.keys(attestation).length !== 2 ||
    !Object.hasOwn(attestation, "toolCallId") ||
    !Object.hasOwn(attestation, "payload") ||
    !attested ||
    attestation.toolCallId !== receipt.toolCallId ||
    canonical(attested) !== receipt.text ||
    call.providerExecuted === true ||
    result.providerExecuted === true ||
    call.toolName !== REVIEW_SUBMISSION_TOOL ||
    result.toolName !== REVIEW_SUBMISSION_TOOL ||
    call.toolCallId !== receipt.toolCallId ||
    result.toolCallId !== receipt.toolCallId ||
    output?.type !== "json" ||
    parseReceipt(call.input, output.value) !== receipt.text
  )
    return { status: "invalid" };
  return { status: "accepted", ...receipt };
}
