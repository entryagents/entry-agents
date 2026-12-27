import { describe, expect, test } from "bun:test";
import { generateText, streamText, stepCountIs, type UIMessage } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import {
  REVIEW_SUBMISSION_RECEIPT,
  type ReviewSubmissionAttestation,
  type ReviewSubmission,
} from "./review-submission";
import { createSubmitPrReviewTool } from "./tools/submit-pr-review";

const payload: ReviewSubmission = {
  verdict: "comment",
  coverage: "partial",
  confidence: 2,
  summary: "Evidence is incomplete; no merge-blocking finding was established.",
  findings: [],
};

describe("review submission tool", () => {
  test("actual AI SDK tool execution emits one structured receipt without a second inference", async () => {
    let calls = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        calls++;
        return {
          content: [
            { type: "text", text: "Private synthetic preamble." },
            {
              type: "tool-call",
              toolCallId: "call-1",
              toolName: "submit_pr_review",
              input: JSON.stringify(payload),
            },
          ],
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
          warnings: [],
        };
      },
    });
    const attestations: ReviewSubmissionAttestation[] = [];
    const result = await generateText({
      model,
      tools: {
        submit_pr_review: createSubmitPrReviewTool((receipt) =>
          attestations.push(receipt),
        ),
      },
      prompt: "Synthetic code review fixture.",
    });
    expect(calls).toBe(1);
    expect(attestations).toEqual([{ toolCallId: "call-1", payload }]);
    expect(result.finishReason).toBe("tool-calls");
    expect(result.response.messages).toContainEqual(
      expect.objectContaining({
        role: "tool",
        content: expect.arrayContaining([
          expect.objectContaining({
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "submit_pr_review",
            output: expect.objectContaining({
              type: "json",
              value: { ok: true, kind: REVIEW_SUBMISSION_RECEIPT, payload },
            }),
          }),
        ]),
      }),
    );
    expect(result.toolResults[0]?.output).toEqual({
      ok: true,
      kind: REVIEW_SUBMISSION_RECEIPT,
      payload,
    });
    expect(JSON.stringify(result.toolResults[0]?.output)).not.toContain(
      "Private synthetic",
    );
  });
  for (const raw of ["tool_calls", "tool_use"] as const) {
    test(`SDK streaming ${raw} produces one UI receipt and matching JSON result`, async () => {
      let calls = 0;
      let message: UIMessage | undefined;
      const toolCallId = "stream-call";
      const model = new MockLanguageModelV3({
        doStream: async () => {
          calls++;
          return {
            stream: simulateReadableStream({
              initialDelayInMs: null,
              chunkDelayInMs: null,
              chunks: [
                { type: "stream-start", warnings: [] },
                { type: "text-start", id: "text-1" },
                {
                  type: "text-delta",
                  id: "text-1",
                  delta: "Synthetic preamble.",
                },
                { type: "text-end", id: "text-1" },
                {
                  type: "tool-input-start",
                  id: toolCallId,
                  toolName: "submit_pr_review",
                },
                {
                  type: "tool-input-delta",
                  id: toolCallId,
                  delta: JSON.stringify(payload),
                },
                { type: "tool-input-end", id: toolCallId },
                {
                  type: "tool-call",
                  toolCallId,
                  toolName: "submit_pr_review",
                  input: JSON.stringify(payload),
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw },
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
          };
        },
      });
      const attestations: ReviewSubmissionAttestation[] = [];
      const result = streamText({
        model,
        tools: {
          submit_pr_review: createSubmitPrReviewTool((receipt) =>
            attestations.push(receipt),
          ),
        },
        stopWhen: stepCountIs(1),
        prompt: "Synthetic review.",
      });
      const stream = result.toUIMessageStream({
        onFinish: ({ responseMessage }) => {
          message = responseMessage;
        },
      });
      for await (const _chunk of stream) {
        // Consume the same SDK stream used by Entry.
      }
      expect(calls).toBe(1);
      expect(attestations).toEqual([{ toolCallId, payload }]);
      expect(await result.finishReason).toBe("tool-calls");
      expect(message?.parts).toContainEqual({ type: "step-start" });
      expect(message?.parts).toContainEqual(
        expect.objectContaining({
          type: "tool-submit_pr_review",
          state: "output-available",
          toolCallId,
          input: payload,
          output: { ok: true, kind: REVIEW_SUBMISSION_RECEIPT, payload },
        }),
      );
      expect((await result.response).messages).toContainEqual(
        expect.objectContaining({
          role: "tool",
          content: expect.arrayContaining([
            expect.objectContaining({
              type: "tool-result",
              toolCallId,
              toolName: "submit_pr_review",
              output: {
                type: "json",
                value: { ok: true, kind: REVIEW_SUBMISSION_RECEIPT, payload },
              },
            }),
          ]),
        }),
      );
    });
  }
});
