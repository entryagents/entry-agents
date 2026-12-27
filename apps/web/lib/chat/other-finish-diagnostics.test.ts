import { expect, test } from "bun:test";
import { buildOtherFinishDiagnostic } from "./other-finish-diagnostics";

test("other finish diagnostic bounds untrusted fields and never traverses private payload objects", () => {
  const marker = "SYNTH_PRIVATE_PROVIDER_PAYLOAD_Q17";
  const body = {
    status: marker,
    incomplete_details: { reason: marker, raw: marker },
    error: { message: marker },
  };
  const step = {
    stepNumber: 1,
    model: { provider: marker, modelId: `sk-${marker}` },
    finishReason: "other",
    rawFinishReason: marker,
    usage: { inputTokens: 100, outputTokens: 20, raw: marker },
    warnings: [marker],
    content: [{ type: "reasoning", text: marker }],
    toolCalls: [{ input: marker, invalid: true, providerExecuted: true }],
    toolResults: [{ output: marker, preliminary: true }],
    request: { body: marker },
    response: {
      statusCode: 429,
      body,
      messages: [{ content: marker }],
      get headers() {
        throw new Error(marker);
      },
    },
    providerMetadata: { secret: marker },
  };
  const input = {
    workflowRunId: "wrun_fixture",
    selectedModelId: `sk-${marker}`,
    modelId: "fixture/model",
    modelCatalog: [{ id: "fixture/model" }, { id: `sk-${marker}` }],
    finishReason: "other",
    rawFinishReason: marker,
    stepUsage: {
      inputTokens: Number.NaN,
      outputTokens: -1,
      totalTokens: 15,
      raw: marker,
    },
    steps: Array.from({ length: 40 }, () => step),
    phase: "resolved" as const,
    invocationFinishReason: "other",
    metadataReconstructed: true,
    metadataUnconfirmed: false,
    stepFinished: true,
    streamOutputObserved: true,
    streamWriteFailed: false,
    liveToolCount: 1,
    providerQuotaExhausted: false,
  };
  const result = buildOtherFinishDiagnostic(input);
  const wire = JSON.stringify(result);
  expect(wire).not.toContain(marker);
  expect(wire.length).toBeLessThan(8192);
  expect(result).toMatchObject({
    workflowRunId: "wrun_fixture",
    modelId: "fixture/model",
    selectedModelId: null,
    finishReason: "other",
    rawFinishReason: "other",
    usage: { inputTokens: null, outputTokens: null, totalTokens: 15 },
    stepCount: 40,
    recovery: { metadataReconstructed: true },
  });
  if (!("stepDiagnostics" in result) || !result.stepDiagnostics)
    throw new Error("Expected bounded diagnostics");
  expect(result.stepDiagnostics).toHaveLength(8);
  expect(result.stepDiagnostics[0]).toMatchObject({
    provider: "other",
    modelId: null,
    providerStatus: "other",
    incompleteReason: "other",
    httpStatus: 429,
    warningCount: 1,
    contentCount: 1,
    toolCalls: { count: 1, invalid: 1, providerExecuted: 1 },
    toolResults: { count: 1, preliminary: 1 },
    responseMessageCount: 1,
  });
  expect(result.stepDiagnostics[0]).not.toHaveProperty("response");
  expect(result.stepDiagnostics[0]).not.toHaveProperty("providerMetadata");
});
