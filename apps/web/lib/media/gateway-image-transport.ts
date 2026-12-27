import type {
  GenerateImageAspectRatio,
  GenerateImageToolResult,
} from "@entry-agents/agent";
import { decodePng, readImagePayload } from "./image-png";
import type { GatewayImageModel, ImageSize } from "./image-catalog";

const ASPECT_RATIO_TO_SIZE: Record<GenerateImageAspectRatio, string> = {
  "1:1": "1024x1024",
  "16:9": "1536x1024",
  "4:3": "1536x1024",
  "9:16": "1024x1536",
  "3:4": "1024x1536",
};

export function resolveGatewayImageSize(
  model: GatewayImageModel,
  aspectRatio: GenerateImageAspectRatio,
): ImageSize | null {
  const size = ASPECT_RATIO_TO_SIZE[aspectRatio] as ImageSize | undefined;
  return size && model.sizes.includes(size) ? size : null;
}

function resolveGatewayImageEndpoint(): {
  endpoint: string;
  apiKey: string;
} | null {
  const raw = process.env.GATEWAY_BASE_URL?.trim();
  const key = process.env.GATEWAY_API_KEY?.trim();
  if (!raw || !key) return null;
  try {
    const url = new URL(raw);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return null;
    const pathname = url.pathname.replace(/\/+$/, "");
    // The managed gateway's base is its v1 URL.
    if (!pathname.endsWith("/v1")) return null;
    url.pathname = `${pathname}/images/generations`;
    return { endpoint: url.toString(), apiKey: key };
  } catch {
    return null;
  }
}

export function isImageGenerationConfigured(): boolean {
  return resolveGatewayImageEndpoint() !== null;
}

export interface VerifiedGatewayImage {
  bytes: Buffer;
  receiptId: string;
  costMicros: number;
}

/** Single dispatch; the caller must establish a durable claim and settle
 * the attested result before exposing the image or asking for a workspace. */
export async function requestGatewayImage(params: {
  prompt: string;
  model: GatewayImageModel;
  size: ImageSize;
  operationId: string;
  signal?: AbortSignal;
}): Promise<VerifiedGatewayImage> {
  const endpoint = resolveGatewayImageEndpoint();
  if (
    !endpoint ||
    !params.model.sizes.includes(params.size) ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(params.operationId)
  ) {
    throw new Error("image_request_unavailable");
  }
  const timeout = AbortSignal.timeout(180_000);
  const signal = params.signal
    ? AbortSignal.any([params.signal, timeout])
    : timeout;
  let response: Response;
  try {
    response = await fetch(endpoint.endpoint, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${endpoint.apiKey}`,
        "Idempotency-Key": params.operationId,
      },
      body: JSON.stringify({
        model: params.model.id,
        prompt: params.prompt,
        size: params.size,
        n: 1,
        max_cost_usd: params.model.costMicros / 1_000_000,
      }),
    });
  } catch {
    throw new Error("image_gateway_transport");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    // No raw body or URL. A failure after dispatch is not proof of free usage.
    throw new Error("image_gateway_rejected");
  }
  const payload = await readImagePayload(response);
  if (!payload || typeof payload !== "object")
    throw new Error("image_invalid_receipt");
  const envelope = payload as Record<string, unknown>;
  const usage = envelope.usage as Record<string, unknown> | null;
  const receiptId = envelope.id;
  const listedCost = usage?.cost_usd;
  if (
    typeof receiptId !== "string" ||
    !/^[a-zA-Z0-9_.:-]{16,128}$/.test(receiptId) ||
    envelope.model !== params.model.id ||
    envelope.operation_id !== params.operationId ||
    response.headers.get("x-gateway-request-id") !== receiptId ||
    usage?.images !== 1 ||
    typeof listedCost !== "number" ||
    !Number.isFinite(listedCost) ||
    Math.abs(listedCost * 1_000_000 - params.model.costMicros) > 0.000001 ||
    !Array.isArray(envelope.data) ||
    envelope.data.length !== 1
  )
    throw new Error("image_invalid_receipt");
  const first = envelope.data[0];
  if (!first || typeof first !== "object")
    throw new Error("image_invalid_payload");
  // No provider URL is fetched, even if it accompanies valid image bytes.
  const bytes = decodePng(first.b64_json);
  if (!bytes) throw new Error("image_invalid_payload");
  return { bytes, receiptId, costMicros: params.model.costMicros };
}

/** A published URL is the authenticated application route, not provider,
 * signed R2, public Blob or data URL. base64 exists only inside the tool
 * callback for an explicitly requested workspace write, never the result UI.
 */
export function buildGeneratedImageResult(params: {
  verified: VerifiedGatewayImage;
  operationId: string;
  modelId: string;
}): GenerateImageToolResult {
  if (!/^[a-f0-9]{64}$/.test(params.operationId))
    throw new Error("image_invalid_operation");
  return {
    url: `/api/media/generated-images/${params.operationId}`,
    mimeType: "image/png",
    revisedPrompt: null,
    model: params.modelId,
    base64: params.verified.bytes.toString("base64"),
    costUsd: params.verified.costMicros / 1_000_000,
  };
}
