import { expect, test } from "bun:test";
import { streamText, stepCountIs, type UIMessage } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { createSubmitPrReviewTool } from "../../../../packages/agent/tools/submit-pr-review";
import type { ReviewSubmissionAttestation } from "@entry-agents/agent/review-submission";
import {
  canRecoverCompletedStep,
  reconstructStepModelMessages,
} from "../chat/reconstruct-step-model-messages";
import {
  evaluatePrReviewSubmission,
  projectReviewSubmissionBoundary,
} from "./review-submission";

const payload = {
  verdict: "comment",
  coverage: "partial",
  confidence: 2,
  summary: "Synthetic incomplete evidence.",
  findings: [],
} as const;

async function runFixture() {
  const attestations: ReviewSubmissionAttestation[] = [];
  const model = new MockLanguageModelV3({
    doStream: async () => ({
      stream: simulateReadableStream({
        initialDelayInMs: null,
        chunkDelayInMs: null,
        chunks: [
          { type: "stream-start", warnings: [] },
          {
            type: "tool-call",
            toolCallId: "call-review",
            toolName: "submit_pr_review",
            input: JSON.stringify(payload),
          },
          {
            type: "finish",
            finishReason: { unified: "tool-calls", raw: "tool_use" },
            usage: {
              inputTokens: {
                total: 10,
                noCache: 10,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 5, text: 5, reasoning: 0 },
            },
          },
        ],
      }),
    }),
  });
  const result = streamText({
    model,
    tools: {
      submit_pr_review: createSubmitPrReviewTool((r) => attestations.push(r)),
    },
    stopWhen: stepCountIs(1),
    prompt: "Synthetic review.",
  });
  let message: UIMessage | undefined;
  const liveStepToolParts = new Map<string, unknown>();
  const liveStepToolOrder: string[] = [];
  for await (const part of result.toUIMessageStream({
    onFinish: ({ responseMessage }) => {
      message = responseMessage;
    },
  })) {
    if (part.type === "tool-input-available") {
      liveStepToolOrder.push(part.toolCallId);
      liveStepToolParts.set(part.toolCallId, {
        type: `tool-${part.toolName}`,
        toolCallId: part.toolCallId,
        state: "input-available",
        input: part.input,
        providerExecuted: part.providerExecuted,
      });
    } else if (part.type === "tool-output-available") {
      const existing = liveStepToolParts.get(part.toolCallId) as Record<
        string,
        unknown
      >;
      liveStepToolParts.set(part.toolCallId, {
        ...existing,
        state: "output-available",
        output: part.output,
        preliminary: part.preliminary,
        providerExecuted:
          existing.providerExecuted === true || part.providerExecuted === true,
      });
    }
  }
  expect(message).toBeDefined();
  expect(attestations).toHaveLength(1);
  expect(await result.finishReason).toBe("tool-calls");
  const recover = () =>
    reconstructStepModelMessages({
      streamedTextOrder: [],
      streamedTextById: new Map(),
      liveStepToolOrder,
      liveStepToolParts,
    });
  return {
    message: message!,
    attestations,
    recover,
    liveStepToolParts,
    originalMessages: (await result.response).messages,
  };
}

test("completed SDK tool receipt survives post-stream fault and exact reconstruction", async () => {
  const f = await runFixture();
  const healthy = {
    parts: f.message.parts,
    previousParts: [],
    responseMessages: f.originalMessages,
    attestations: f.attestations,
    finishReason: "tool-calls",
  };
  expect(evaluatePrReviewSubmission(healthy).status).toBe("accepted");
  try {
    throw new Error("Synthetic post-stream exception");
  } catch {
    const reconstructed = f.recover();
    expect(reconstructed.completedToolCount).toBe(1);
    const recovery = {
      metadataUnconfirmed: false,
      stepFinished: true,
      inStreamError: false,
      rawStreamError: false,
      finishReason: "tool-calls",
      visibleText: false,
      mayHaveExecutedTool: true,
      completedToolCount: reconstructed.completedToolCount,
      liveToolCount: f.liveStepToolParts.size,
    };
    expect(canRecoverCompletedStep(recovery)).toBe(true);
    for (const blocked of [
      { metadataUnconfirmed: true },
      { stepFinished: false },
      { inStreamError: true },
      { rawStreamError: true },
      { finishReason: "error" },
      { completedToolCount: 0 },
      { liveToolCount: 2 },
    ])
      expect(canRecoverCompletedStep({ ...recovery, ...blocked })).toBe(false);
    const oldBoundary = {
      ...healthy,
      responseMessages: reconstructed.messages,
      attestations: [],
    };
    expect(evaluatePrReviewSubmission(oldBoundary)).toEqual({
      status: "invalid",
      reason: "attestation_count",
    });
    const boundary = projectReviewSubmissionBoundary({
      ...healthy,
      responseMessages: reconstructed.messages,
      enabled: true,
      attestationUnsafe: false,
      metadataReconstructed: true,
    });
    expect(boundary.reviewSubmissionPreflight).toBe("accepted");
    expect(boundary.reviewSubmissionMetadataReconstructed).toBe(true);
    expect(
      evaluatePrReviewSubmission({
        ...oldBoundary,
        attestations: boundary.reviewSubmissionAttestations,
      }),
    ).toEqual(evaluatePrReviewSubmission(healthy));
  }
});

test("reconstruction never fabricates or silently redacts receipts", async () => {
  const f = await runFixture();
  const base = {
    parts: f.message.parts,
    previousParts: [],
    responseMessages: f.recover().messages,
    attestations: f.attestations,
    finishReason: "tool-calls",
    enabled: true,
    attestationUnsafe: false,
    metadataReconstructed: true,
  };
  for (const variant of [
    { attestations: [] },
    { attestations: [...f.attestations, ...f.attestations] },
    { attestationUnsafe: true },
    { redact: () => ({ redacted: true }) },
    {
      redact: () => {
        throw new Error("redactor fault");
      },
    },
    { providerExecutedToolCallIds: new Set(["call-review"]) },
    { recoveredOriginalFinishReason: "length" },
    { recoveredOriginalFinishReason: "content-filter" },
    { recoveredOriginalFinishReason: "unconfirmed" },
  ]) {
    const boundary = projectReviewSubmissionBoundary({ ...base, ...variant });
    expect(boundary.reviewSubmissionPreflight).toBe("attestation_count");
  }
  const part = f.liveStepToolParts.get("call-review") as Record<
    string,
    unknown
  >;
  f.liveStepToolParts.set("call-review", { ...part, preliminary: true });
  expect(f.recover().completedToolCount).toBe(0);
  expect(
    projectReviewSubmissionBoundary({
      ...base,
      responseMessages: f.recover().messages,
    }).reviewSubmissionPreflight,
  ).not.toBe("accepted");
});

test("cancelled or uncertain execution cannot be promoted through fallback", () => {
  expect(
    projectReviewSubmissionBoundary({
      enabled: false,
      parts: [],
      previousParts: [],
      responseMessages: [],
      attestations: [],
      attestationUnsafe: false,
      finishReason: "tool-calls",
      metadataReconstructed: true,
    }),
  ).toEqual({});
  expect(
    evaluatePrReviewSubmission({
      parts: [],
      previousParts: [],
      responseMessages: [],
      attestations: [],
      attestationUnsafe: true,
      finishReason: "stop",
    }),
  ).toEqual({ status: "invalid", reason: "attestation_count" });
});

test("1024 reconstructed receipt safety combinations fail closed except the complete proof", async () => {
  const f = await runFixture();
  const messages = f.recover().messages;
  let accepted = 0;
  for (let mask = 0; mask < 1024; mask++) {
    const has = (bit: number) => Boolean(mask & (1 << bit));
    const parts = has(8)
      ? f.message.parts.map((part) =>
          part.type === "tool-submit_pr_review"
            ? { ...part, preliminary: true }
            : part,
        )
      : f.message.parts;
    const params = {
      enabled: !has(0),
      parts,
      previousParts: has(1) ? f.message.parts : [],
      responseMessages: has(7) ? [] : messages,
      attestations: has(2)
        ? []
        : has(3)
          ? [...f.attestations, ...f.attestations]
          : f.attestations,
      attestationUnsafe: false,
      providerExecutedToolCallIds: has(4)
        ? new Set(["call-review"])
        : new Set<string>(),
      ...(has(5)
        ? {
            redact: () => {
              throw new Error("Synthetic redactor failure");
            },
          }
        : {}),
      recoveredOriginalFinishReason: has(6) ? "length" : "tool-calls",
      finishReason: has(9) ? "error" : "tool-calls",
      metadataReconstructed: true,
    };
    const projected = projectReviewSubmissionBoundary(params);
    const result = evaluatePrReviewSubmission({
      ...params,
      attestations: projected.reviewSubmissionAttestations ?? [],
      attestationUnsafe: projected.reviewSubmissionAttestationUnsafe === true,
    });
    if (result.status === "accepted") accepted++;
    expect(result.status === "accepted").toBe(mask === 0);
  }
  expect(accepted).toBe(1);
});
