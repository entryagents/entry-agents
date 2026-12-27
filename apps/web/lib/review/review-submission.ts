import {
  REVIEW_SUBMISSION_TOOL,
  readReviewSubmissionReceipt,
  validateReviewSubmission,
  type ReviewSubmission,
  type ReviewSubmissionAttestation,
} from "@entry-agents/agent/review-submission";
import { extractPrReviewPayload } from "./publishable-output";

type Part = Record<string, unknown>;
type Submission = {
  toolCallId: string;
  text: string;
};
const rejectionCodes = [
  "attestation_container",
  "finish_reason",
  "nonfresh_marker",
  "prior_submission",
  "sdk_call_count",
  "sdk_result_count",
  "attestation_count",
  "ui_receipt",
  "attestation_shape",
  "attestation_payload",
  "attestation_id",
  "attestation_mismatch",
  "provider_executed",
  "sdk_tool_name",
  "sdk_id",
  "sdk_output_kind",
  "sdk_receipt_mismatch",
  "pending_interaction",
  "unsettled_tool",
] as const;

export type ReviewSubmissionRejection = (typeof rejectionCodes)[number];
type Evaluation =
  | { status: "none" }
  | { status: "invalid"; reason: ReviewSubmissionRejection }
  | ({ status: "accepted" } & Submission);

export type ReviewSubmissionDiagnosticCode =
  | ReviewSubmissionRejection
  | "accepted"
  | "none"
  | "unavailable";

export type ReviewSubmissionDiagnostic = {
  beforeBoundary: ReviewSubmissionDiagnosticCode;
  afterBoundary: ReviewSubmissionRejection;
  metadataReconstructed: boolean | null;
};

function invalid(reason: ReviewSubmissionRejection): Evaluation {
  return { status: "invalid", reason };
}

/** Project only fixed diagnostic labels; never serialize text, input, output,
 * IDs, hashes, or arbitrary strings from the provider/step boundary. */
export function reviewSubmissionDiagnosticCode(
  evaluation: Evaluation,
): ReviewSubmissionDiagnosticCode {
  return evaluation.status === "invalid"
    ? evaluation.reason
    : evaluation.status;
}

export function readReviewSubmissionDiagnosticCode(
  value: unknown,
): ReviewSubmissionDiagnosticCode {
  if (value === "accepted" || value === "none") return value;
  return rejectionCodes.find((code) => code === value) ?? "unavailable";
}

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
    part.preliminary === true ||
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
  attestationUnsafe?: boolean;
  finishReason: string | null | undefined;
}): Evaluation {
  // Durable workflow results cross a serialization boundary. A present malformed
  // attestation must never fall back to text publication or be treated as absent.
  if (!Array.isArray(params.attestations))
    return invalid("attestation_container");
  if (params.attestationUnsafe === true) return invalid("attestation_count");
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
    return invalid("finish_reason");
  const markerCount = (parts: readonly unknown[]) =>
    parts.filter((part) => record(part)?.type === "step-start").length;
  if (markerCount(params.parts) <= markerCount(params.previousParts))
    return invalid("nonfresh_marker");
  if (
    params.previousParts.some((part) => {
      const p = record(part);
      return p !== null && isSubmissionAttempt(p);
    })
  )
    return invalid("prior_submission");
  if (modelCalls.length !== 1) return invalid("sdk_call_count");
  if (results.length !== 1) return invalid("sdk_result_count");
  if (params.attestations.length !== 1) return invalid("attestation_count");
  const receipt = extractTerminalReviewSubmission(params.parts);
  if (!receipt) return invalid("ui_receipt");
  const [call] = modelCalls;
  const [result] = results;
  const attestation = record(params.attestations[0]);
  if (
    !attestation ||
    Object.keys(attestation).length !== 2 ||
    !Object.hasOwn(attestation, "toolCallId") ||
    !Object.hasOwn(attestation, "payload")
  )
    return invalid("attestation_shape");
  const attested = validateReviewSubmission(attestation.payload);
  if (!attested) return invalid("attestation_payload");
  if (attestation.toolCallId !== receipt.toolCallId)
    return invalid("attestation_id");
  if (canonical(attested) !== receipt.text)
    return invalid("attestation_mismatch");
  if (call?.providerExecuted === true || result?.providerExecuted === true)
    return invalid("provider_executed");
  if (
    call?.toolName !== REVIEW_SUBMISSION_TOOL ||
    result?.toolName !== REVIEW_SUBMISSION_TOOL
  )
    return invalid("sdk_tool_name");
  if (
    call.toolCallId !== receipt.toolCallId ||
    result.toolCallId !== receipt.toolCallId
  )
    return invalid("sdk_id");
  const output = record(result.output);
  if (output?.type !== "json") return invalid("sdk_output_kind");
  if (parseReceipt(call.input, output.value) !== receipt.text)
    return invalid("sdk_receipt_mismatch");
  return { status: "accepted", ...receipt };
}

type ReviewSubmissionBoundaryProjection = {
  reviewSubmissionPreflight?: ReviewSubmissionDiagnosticCode;
  reviewSubmissionMetadataReconstructed?: boolean;
  reviewSubmissionAttestationUnsafe?: true;
  reviewSubmissionAttestations?: ReviewSubmissionAttestation[];
};

/** Transport execution receipts through either complete step return path.
 * Reconstructed messages are only corroborating evidence, never a source of
 * attestation. A redacted or ambiguous execution cannot be promoted. */
export function projectReviewSubmissionBoundary(params: {
  enabled: boolean;
  parts: readonly unknown[];
  previousParts: readonly unknown[];
  responseMessages: readonly unknown[];
  attestations: readonly ReviewSubmissionAttestation[];
  attestationUnsafe: boolean;
  providerExecutedToolCallIds?: ReadonlySet<string>;
  redact?: (value: unknown) => unknown;
  finishReason: string | null | undefined;
  metadataReconstructed: boolean;
  /** The recovered loop may normalize a finish to stop; typed review cannot. */
  recoveredOriginalFinishReason?: string;
}): ReviewSubmissionBoundaryProjection {
  if (!params.enabled) return {};
  // If any receipt was redacted, do not forward *any* receipt: reducing a
  // duplicate submission to one apparently valid attestation is unsafe.
  let unsafe =
    params.attestationUnsafe ||
    (params.attestations.length > 0 &&
      params.recoveredOriginalFinishReason !== undefined &&
      params.recoveredOriginalFinishReason !== "stop" &&
      params.recoveredOriginalFinishReason !== "tool-calls");
  try {
    unsafe ||= params.attestations.some((receipt) =>
      params.providerExecutedToolCallIds?.has(receipt.toolCallId),
    );
    unsafe ||= params.attestations.some(
      (receipt) =>
        params.redact &&
        JSON.stringify(params.redact(receipt)) !== JSON.stringify(receipt),
    );
  } catch {
    unsafe = true;
  }
  const attestations = unsafe ? [] : [...params.attestations];
  let preflight: ReviewSubmissionDiagnosticCode = "unavailable";
  try {
    preflight = reviewSubmissionDiagnosticCode(
      evaluatePrReviewSubmission({
        parts: params.parts,
        previousParts: params.previousParts,
        responseMessages: params.responseMessages,
        attestations,
        attestationUnsafe: unsafe,
        finishReason: params.finishReason,
      }),
    );
  } catch {
    // Diagnostics cannot interrupt the step result.
  }
  return {
    reviewSubmissionPreflight: preflight,
    reviewSubmissionMetadataReconstructed: params.metadataReconstructed,
    ...(unsafe ? { reviewSubmissionAttestationUnsafe: true as const } : {}),
    ...(attestations.length > 0
      ? { reviewSubmissionAttestations: attestations }
      : {}),
  };
}
