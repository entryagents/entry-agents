import { describe, expect, test } from "bun:test";
import {
  REVIEW_SUBMISSION_RECEIPT,
  REVIEW_SUBMISSION_TOOL,
  type ReviewSubmission,
} from "@entry-agents/agent/review-submission";
import { extractPrReviewPayload } from "./publishable-output";
import {
  evaluatePrReviewSubmission,
  extractTerminalReviewSubmission,
  readReviewSubmissionDiagnosticCode,
  reviewSubmissionDiagnosticCode,
} from "./review-submission";

const payload: ReviewSubmission = {
  verdict: "approve",
  coverage: "complete",
  confidence: 3,
  summary: "The scoped changes have no demonstrated merge-blocking issues.",
  findings: [],
};
const receipt = { ok: true, kind: REVIEW_SUBMISSION_RECEIPT, payload };
const submissionPart = {
  type: "tool-submit_pr_review",
  toolCallId: "current",
  state: "output-available",
  input: payload,
  output: receipt,
};
const call = {
  type: "tool-call",
  toolName: REVIEW_SUBMISSION_TOOL,
  toolCallId: "current",
  input: payload,
};
const result = {
  type: "tool-result",
  toolName: REVIEW_SUBMISSION_TOOL,
  toolCallId: "current",
  output: { type: "json", value: receipt },
};
const previousParts = [
  { type: "step-start" },
  { type: "tool-github_read", state: "output-available" },
];
const narration = "Unpublished synthetic narration. ".repeat(16);
const parts = [
  ...previousParts,
  { type: "step-start" },
  { type: "text", text: narration },
  { type: "reasoning", text: "Unpublished synthetic reasoning." },
  submissionPart,
];
const responseMessages = [
  { role: "assistant", content: [{ type: "text", text: narration }, call] },
  { role: "tool", content: [result] },
];

function evaluate(
  overrides: Partial<Parameters<typeof evaluatePrReviewSubmission>[0]> = {},
) {
  return evaluatePrReviewSubmission({
    parts,
    previousParts,
    responseMessages,
    attestations: [{ toolCallId: "current", payload }],
    finishReason: "tool-calls",
    ...overrides,
  });
}

describe("typed terminal review boundary", () => {
  test("noisy legacy approval is rejected; a distinct accepted receipt can safely carry the same result", () => {
    const legacy =
      "\x60\x60\x60json\n" + JSON.stringify(payload) + "\n\x60\x60\x60";
    expect(
      extractPrReviewPayload(narration + "\n\n" + legacy, true, {
        recoverTerminalComment: true,
      }).isStructuredReview,
    ).toBe(false);
    const durableWire = JSON.stringify({
      parts,
      previousParts,
      responseMessages,
      attestations: [{ toolCallId: "current", payload }],
      finishReason: "tool-calls",
    });
    expect(evaluate(JSON.parse(durableWire)).status).toBe("accepted");
    for (const finishReason of ["tool-calls", "stop"]) {
      const accepted = evaluate({ finishReason });
      expect(accepted.status).toBe("accepted");
      if (accepted.status !== "accepted")
        throw new Error("Fixture not accepted");
      expect(accepted.text).not.toContain("Unpublished");
      expect(extractPrReviewPayload(accepted.text, true).verdict).toBe(
        "approve",
      );
      expect(extractPrReviewPayload(accepted.text, false).verdict).toBe(
        "comment",
      );
    }
  });

  test("requires a current unambiguous server receipt and matching SDK tool result", () => {
    for (const overrides of [
      { parts: parts.slice(0, -1) },
      { parts: [submissionPart] },
      { parts: [...parts, submissionPart] },
      {
        parts: [
          ...parts,
          { type: "tool-github_read", state: "output-available" },
        ],
      },
      { previousParts: parts },
      { parts: [...previousParts, submissionPart] },
      { responseMessages: [] },
      { attestations: [] },
      {
        parts: [
          ...parts.slice(0, -1),
          { ...submissionPart, providerExecuted: true },
        ],
      },
      {
        responseMessages: [
          { role: "assistant", content: [{ ...call, providerExecuted: true }] },
          responseMessages[1],
        ],
      },

      { attestations: [{ toolCallId: "different", payload }] },
      {
        attestations: [
          { toolCallId: "current", payload },
          { toolCallId: "current", payload },
        ],
      },
      {
        responseMessages: [
          { role: "assistant", content: [call, call] },
          responseMessages[1],
        ],
      },
      {
        responseMessages: [
          responseMessages[0],
          { role: "tool", content: [result, result] },
        ],
      },
      {
        responseMessages: [
          responseMessages[0],
          { role: "tool", content: [{ ...result, toolCallId: "different" }] },
        ],
      },
      {
        responseMessages: [
          responseMessages[0],
          {
            role: "tool",
            content: [
              {
                ...result,
                output: { type: "text", value: JSON.stringify(receipt) },
              },
            ],
          },
        ],
      },
      {
        parts: [
          ...parts.slice(0, -1),
          { ...submissionPart, state: "output-error" },
        ],
      },
      {
        parts: [
          ...parts,
          { type: "text", state: "streaming", text: "partial" },
        ],
      },
      {
        parts: [
          ...parts.slice(0, -1),
          {
            ...submissionPart,
            type: "dynamic-tool",
            toolName: REVIEW_SUBMISSION_TOOL,
          },
        ],
      },
      { finishReason: "length" },
      { finishReason: "error" },
      { finishReason: "other" },
    ]) {
      expect(evaluate(overrides).status).toBe("invalid");
    }
    expect(
      evaluate({ parts: previousParts, responseMessages: [], attestations: [] })
        .status,
    ).toBe("none");
  });

  test("fails closed on a malformed durable attestation even without a submission attempt", () => {
    for (const attestations of [
      null,
      undefined,
      {},
      { length: 0 },
      { 0: { toolCallId: "current", payload }, length: 1 },
      "[]",
      [null],
      [[]],
      ["current"],
      [{ toolCallId: "current" }],
      [{ toolCallId: {}, payload }],
      [{ toolCallId: "current", payload, extra: true }],
      [{ toolCallId: "current", payload: { ...payload, extra: true } }],
    ]) {
      expect(evaluate({ attestations }).status).toBe("invalid");
      expect(
        evaluate({ parts: previousParts, responseMessages: [], attestations })
          .status,
      ).toBe("invalid");
    }
  });

  test("diagnostic codes identify exact failed checks without raw payload", () => {
    const fixtures = [
      [{ attestations: null }, "attestation_container"],
      [{ finishReason: "error" }, "finish_reason"],
      [{ previousParts: parts }, "nonfresh_marker"],
      [{ responseMessages: [] }, "sdk_call_count"],
      [{ responseMessages: [responseMessages[0]] }, "sdk_result_count"],
      [{ attestations: [] }, "attestation_count"],
      [{ parts: [...parts, submissionPart] }, "ui_receipt"],
      [{ attestations: [{ toolCallId: "current" }] }, "attestation_shape"],
      [
        { attestations: [{ toolCallId: "current", payload: {} }] },
        "attestation_payload",
      ],
      [{ attestations: [{ toolCallId: "other", payload }] }, "attestation_id"],
      [
        {
          attestations: [
            {
              toolCallId: "current",
              payload: { ...payload, summary: "Synthetic different summary" },
            },
          ],
        },
        "attestation_mismatch",
      ],
      [
        {
          responseMessages: [
            {
              role: "assistant",
              content: [{ ...call, providerExecuted: true }],
            },
            responseMessages[1],
          ],
        },
        "provider_executed",
      ],
      [
        {
          responseMessages: [
            {
              role: "assistant",
              content: [{ ...call, toolName: "github_read" }],
            },
            responseMessages[1],
          ],
        },
        "sdk_tool_name",
      ],
      [
        {
          responseMessages: [
            { role: "assistant", content: [{ ...call, toolCallId: "other" }] },
            responseMessages[1],
          ],
        },
        "sdk_id",
      ],
      [
        {
          responseMessages: [
            responseMessages[0],
            {
              role: "tool",
              content: [
                {
                  ...result,
                  output: { type: "text", value: JSON.stringify(receipt) },
                },
              ],
            },
          ],
        },
        "sdk_output_kind",
      ],
      [
        {
          responseMessages: [
            responseMessages[0],
            {
              role: "tool",
              content: [
                {
                  ...result,
                  output: {
                    type: "json",
                    value: {
                      ...receipt,
                      payload: {
                        ...payload,
                        summary: "Synthetic different summary",
                      },
                    },
                  },
                },
              ],
            },
          ],
        },
        "sdk_receipt_mismatch",
      ],
    ] as const;
    for (const [overrides, reason] of fixtures) {
      const evaluation = evaluate(overrides);
      expect(evaluation).toEqual({ status: "invalid", reason });
      expect(reviewSubmissionDiagnosticCode(evaluation)).toBe(reason);
      expect(readReviewSubmissionDiagnosticCode(reason)).toBe(reason);
      expect(JSON.stringify(evaluation)).not.toContain(payload.summary);
    }
    expect(reviewSubmissionDiagnosticCode(evaluate())).toBe("accepted");
    expect(readReviewSubmissionDiagnosticCode("accepted")).toBe("accepted");
    expect(readReviewSubmissionDiagnosticCode("none")).toBe("none");
    for (const untrusted of [
      payload.summary,
      null,
      undefined,
      { code: "sdk_id" },
      ["sdk_id"],
      "SDK_ID",
    ]) {
      expect(readReviewSubmissionDiagnosticCode(untrusted)).toBe("unavailable");
    }
  });

  test("receipt cannot introduce different fields, secret markers, or contradictory verdicts", () => {
    for (const candidate of [
      { ...payload, summary: "<think>private</think>" },
      { ...payload, summary: "ghp_abcdefgh12345678901234567890" },
      { ...payload, summary: "different public field" },
      {
        ...payload,
        findings: [{ severity: "critical", title: "x", description: "y" }],
      },
      { ...payload, coverage: "partial" },
      { ...payload, unexpected: "extra" },
      { ...payload, confidence: 1.2 },
    ]) {
      expect(
        extractTerminalReviewSubmission([
          { type: "step-start" },
          { ...submissionPart, output: { ...receipt, payload: candidate } },
        ]),
      ).toBeNull();
    }
  });
});
