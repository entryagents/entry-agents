import type { LanguageModelMiddleware } from "ai";
import { gatewayCacheUsageMetadataExtractor } from "./gateway-cache-metadata";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The native Responses wire uses total input_tokens. Map that total to
 * the existing receipt validator (whose Chat wire uses prompt_tokens),
 * never to Anthropic's additive input convention. Only retain counters. */
function nativeUsageReceipt(value: unknown): unknown {
  const response = record(value);
  const usage = record(response?.usage);
  if (
    response?.error != null ||
    !usage ||
    typeof usage.input_tokens !== "number"
  )
    return undefined;
  return { usage: { ...usage, prompt_tokens: usage.input_tokens } };
}

/** SDK 3.0.67 drops cache_write_tokens and lifetime details in its native
 * Responses parsed schema. Preserve the raw JSON counters at its explicit
 * raw-response/chunk hook and merge them into provider metadata. No extra
 * requests, no wire mutation, and raw chunks remain hidden unless the caller
 * explicitly requested them. */
export const nativeResponsesCacheReceiptMiddleware: LanguageModelMiddleware = {
  specificationVersion: "v3",
  async wrapGenerate({ doGenerate }) {
    const result = await doGenerate();
    const metadata = await gatewayCacheUsageMetadataExtractor.extractMetadata({
      parsedBody: nativeUsageReceipt(result.response?.body),
    });
    return metadata
      ? {
          ...result,
          providerMetadata: { ...result.providerMetadata, ...metadata },
        }
      : result;
  },
  async wrapStream({ model, params }) {
    const requestedRaw = params.includeRawChunks === true;
    const result = await model.doStream({ ...params, includeRawChunks: true });
    const extractor =
      gatewayCacheUsageMetadataExtractor.createStreamExtractor();
    return {
      ...result,
      stream: result.stream.pipeThrough(
        new TransformStream({
          transform(part, controller) {
            if (part.type === "raw") {
              const frame = record(part.rawValue);
              if (
                frame?.type === "response.completed" ||
                frame?.type === "response.incomplete"
              ) {
                extractor.processChunk(nativeUsageReceipt(frame.response));
              }
              if (requestedRaw) controller.enqueue(part);
              return;
            }
            if (part.type === "finish") {
              const metadata = extractor.buildMetadata();
              controller.enqueue(
                metadata
                  ? {
                      ...part,
                      providerMetadata: {
                        ...part.providerMetadata,
                        ...metadata,
                      },
                    }
                  : part,
              );
              return;
            }
            controller.enqueue(part);
          },
        }),
      ),
    };
  },
};
