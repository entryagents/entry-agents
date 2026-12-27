import { describe, expect, test } from "bun:test";
import {
  streamText,
  stepCountIs,
  tool,
  type StepResult,
  type ToolSet,
} from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { z } from "zod";
import {
  isSdkStepReceiptCollection,
  projectSdkStepReceipt,
} from "./sdk-step-receipt";
import { estimateStepCost } from "@/app/workflows/gateway-metadata";

const modelId = "fixture-model";
const providerMetadata = { gateway: { cacheWriteTokens: 3 } };

async function sdkStepReceipt(withTool: boolean) {
  const fixture = new MockLanguageModelV3({
    modelId,
    doStream: async () => ({
      stream: simulateReadableStream({
        initialDelayInMs: null,
        chunkDelayInMs: null,
        chunks: [
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: "Synthetic receipt" },
          { type: "text-end", id: "t" },
          ...(withTool
            ? ([
                {
                  type: "tool-call",
                  toolCallId: "call-1",
                  toolName: "fixture_tool",
                  input: "{}",
                },
              ] as const)
            : []),
          {
            type: "finish",
            finishReason: {
              unified: withTool ? "tool-calls" : "stop",
              raw: withTool ? "tool_calls" : "stop",
            },
            usage: {
              inputTokens: {
                total: 10,
                noCache: 8,
                cacheRead: 2,
                cacheWrite: undefined,
              },
              outputTokens: { total: 5, text: 5, reasoning: 0 },
            },
            providerMetadata,
          },
        ],
      }),
    }),
  });
  const result = streamText({
    model: fixture,
    prompt: "Synthetic local provider",
    tools: {
      fixture_tool: tool({
        inputSchema: z.object({}),
        execute: async () => ({ ok: true }),
      }),
    },
    stopWhen: stepCountIs(1),
  });
  // Consume the same real SDK UI stream used by Entry; no network/model calls.
  for await (const _chunk of result.toUIMessageStream()) {
    // The final metadata is resolved only after the stream runs.
  }
  const steps = await result.steps;
  expect(steps).toHaveLength(1);
  expect(fixture.doStreamCalls).toHaveLength(1);
  return steps[0]!;
}

describe("SDK step receipt projection", () => {
  for (const withTool of [false, true]) {
    test(`real SDK prototype getters survive ${withTool ? "tool" : "text only"} receipt accounting`, async () => {
      const step = await sdkStepReceipt(withTool);
      const expectedNames = withTool ? ["fixture_tool"] : [];
      expect(Object.hasOwn(step, "toolCalls")).toBe(false);
      expect(Object.hasOwn(step, "toolResults")).toBe(false);
      expect(step.toolCalls.map((call) => call.toolName)).toEqual(
        expectedNames,
      );
      // Historical implementation dropped both prototype getters. It crashes
      // even when the actual, authoritative tool-call list is empty.
      expect(() =>
        ({ ...step }).toolCalls.map((call) => call.toolName),
      ).toThrow();

      expect(isSdkStepReceiptCollection([step])).toBe(true);
      const projected = projectSdkStepReceipt(step);
      expect(projected.toolCallNames).toEqual(expectedNames);
      expect(projected.toolCalls).toEqual(step.toolCalls);
      expect(projected.toolResults).toEqual(step.toolResults);
      expect(projected.response).toBe(step.response);
      expect(projected.content).toBe(step.content);
      expect(projected.finishReason).toBe(step.finishReason);
      expect(projected.rawFinishReason).toBe(step.rawFinishReason);
      expect(projected.usage.inputTokens).toBe(10);
      expect(projected.usage.outputTokens).toBe(5);
      expect(projected.usage.inputTokenDetails).toMatchObject({
        cacheReadTokens: 2,
        cacheWriteTokens: 3,
        noCacheTokens: 5,
      });
      expect(step.usage.inputTokenDetails.cacheWriteTokens).toBeUndefined();
      const cost = estimateStepCost(
        projected.providerMetadata,
        modelId,
        projected.usage,
        [
          {
            id: modelId,
            cost: { input: 1, output: 2, cache_read: 0.25, cache_write: 1.25 },
          },
        ],
      );
      expect(cost).toBeCloseTo((5 + 0.5 + 3.75 + 10) / 1_000_000, 10);
    });
  }

  test("plain receipts stay supported and omitted optional collections preserve unknown vs zero", async () => {
    const real = await sdkStepReceipt(false);
    expect(isSdkStepReceiptCollection([])).toBe(true);
    for (const invalid of [
      undefined,
      null,
      {},
      [null],
      [{}],
      [{ ...real, stepNumber: NaN }],
      [{ ...real, finishReason: undefined }],
      [{ ...real, usage: undefined }],
    ]) {
      expect(isSdkStepReceiptCollection(invalid)).toBe(false);
    }
    const plain = {
      ...real,
      toolCalls: [{ toolName: "plain" }],
      toolResults: [],
    } as unknown as StepResult<ToolSet>;
    expect(projectSdkStepReceipt(plain).toolCallNames).toEqual(["plain"]);
    const contentOnly = {
      ...real,
      content: [
        { type: "tool-call", toolName: "observed" },
        { type: "tool-result", toolName: "observed" },
      ],
    } as unknown as StepResult<ToolSet>;
    const projectedContent = projectSdkStepReceipt(contentOnly);
    expect(projectedContent.toolCallNames).toEqual(["observed"]);
    expect(projectedContent.toolResults).toHaveLength(1);
    const unknown = {
      ...real,
      content: undefined,
    } as unknown as StepResult<ToolSet>;
    expect(projectSdkStepReceipt(unknown).toolCallNames).toBeUndefined();
    expect(projectSdkStepReceipt(unknown).toolResults).toBeUndefined();
    const empty = { ...real, content: [] } as unknown as StepResult<ToolSet>;
    expect(projectSdkStepReceipt(empty).toolCallNames).toEqual([]);
    expect(projectSdkStepReceipt(empty).toolResults).toEqual([]);
  });
});
