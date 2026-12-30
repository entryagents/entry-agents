import { createHash } from "node:crypto";
import type {
  GenerateImageAspectRatio,
  GenerateImageToolResult,
} from "@entry-agents/agent";
import { decodePng, readImagePayload } from "./image-png";
import {
  imageDimensions,
  quoteImagePair,
  type SelectedImageQuote,
  type GatewayImageModel,
  type ImageSize,
} from "./image-catalog";

/** Prefer an exact requested ratio, including new provider dimensions.
 * For providers with the standard landscape/portrait 3:2 and 2:3 sizes,
 * preserve the legacy approximation; never replace square with landscape
 * or portrait. The output records actual pixel dimensions. */
export function resolveGatewayImageQuote(
  model: GatewayImageModel,
  aspectRatio: GenerateImageAspectRatio,
  quality?: string,
): SelectedImageQuote | null {
  const [w, h] = aspectRatio.split(":").map(Number);
  if (!w || !h) return null;
  const ordered = [
    model.defaultSize,
    ...model.sizes.filter((s) => s !== model.defaultSize),
  ];
  // Determine the size without considering price or quality. A missing
  // tariff for that exact pair must never select another resolution, even
  // when another size shares the aspect ratio or is a legacy approximation.
  const find = (rw: number, rh: number) =>
    ordered.find((size) => {
      const dims = imageDimensions(size);
      return !!dims && dims[0] * rh === dims[1] * rw;
    });
  const size =
    find(w, h) ?? (w > h ? find(3, 2) : h > w ? find(2, 3) : undefined);
  return size ? quoteImagePair(model, size, quality) : null;
}
export function resolveGatewayImageSize(
  model: GatewayImageModel,
  aspectRatio: GenerateImageAspectRatio,
): ImageSize | null {
  return resolveGatewayImageQuote(model, aspectRatio)?.size ?? null;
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

function authorityDigest(endpoint: string): string {
  return createHash("sha256")
    .update("entry-image-gateway-v1:" + endpoint)
    .digest("hex");
}
export function getImageGatewayAuthority(): string | null {
  const endpoint = resolveGatewayImageEndpoint();
  return endpoint ? authorityDigest(endpoint.endpoint) : null;
}

export function isImageGenerationConfigured(): boolean {
  return resolveGatewayImageEndpoint() !== null;
}

export interface VerifiedGatewayImage {
  bytes: Buffer;
  receiptId: string;
  costMicros: number;
  size: ImageSize;
  quality?: string;
  quoteVersion?: string;
}

/** Single dispatch; the caller must establish a durable claim and settle
 * the attested result before exposing the image or asking for a workspace. */
export async function requestGatewayImage(params: {
  prompt: string;
  model: GatewayImageModel;
  size: ImageSize;
  quality?: string;
  operationId: string;
  signal?: AbortSignal;
  gatewayAuthority?: string;
}): Promise<VerifiedGatewayImage> {
  const endpoint = resolveGatewayImageEndpoint();
  const quote = quoteImagePair(params.model, params.size, params.quality);
  if (
    !endpoint ||
    (params.gatewayAuthority !== undefined &&
      authorityDigest(endpoint.endpoint) !== params.gatewayAuthority) ||
    !quote ||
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
        max_cost_usd: quote.costMicros / 1_000_000,
        ...(quote.quoteVersion
          ? { quality: quote.quality, image_quote_version: quote.quoteVersion }
          : {}),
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
    listedCost !== quote.costMicros / 1_000_000 ||
    (quote.quoteVersion !== undefined &&
      (envelope.size !== quote.size ||
        envelope.quality !== quote.quality ||
        envelope.image_quote_version !== quote.quoteVersion)) ||
    !Array.isArray(envelope.data) ||
    envelope.data.length !== 1
  )
    throw new Error("image_invalid_receipt");
  const first = envelope.data[0];
  if (!first || typeof first !== "object")
    throw new Error("image_invalid_payload");
  // No provider URL is fetched, even if it accompanies valid image bytes.
  const bytes = decodePng(first.b64_json);
  const dims = imageDimensions(params.size);
  // The gateway validates bounded decompression and actual dimensions before
  // a successful receipt. Recheck dimensions and structure at this boundary.
  if (
    !bytes ||
    !dims ||
    bytes.readUInt32BE(16) !== dims[0] ||
    bytes.readUInt32BE(20) !== dims[1]
  )
    throw new Error("image_invalid_payload");
  return {
    bytes,
    receiptId,
    costMicros: quote.costMicros,
    size: quote.size,
    ...(quote.quality ? { quality: quote.quality } : {}),
    ...(quote.quoteVersion ? { quoteVersion: quote.quoteVersion } : {}),
  };
}

/** Authenticated metadata only, never a second generation request. */
export type GatewayImageRefusal = {
  receiptId: string;
  gatewayAuthority: string;
  operationId: string;
  modelId: string;
  size: string;
  quality: string;
  version: string;
  quotedCostMicros: number;
};
export async function lookupGatewayImageRefusal(
  input: Omit<GatewayImageRefusal, "receiptId">,
): Promise<GatewayImageRefusal | null> {
  const endpoint = resolveGatewayImageEndpoint();
  if (
    !endpoint ||
    authorityDigest(endpoint.endpoint) !== input.gatewayAuthority ||
    !/^[a-f0-9]{64}$/.test(input.operationId) ||
    !/^[a-f0-9]{64}$/.test(input.version) ||
    !Number.isSafeInteger(input.quotedCostMicros) ||
    input.quotedCostMicros <= 0
  )
    return null;
  try {
    const url = new URL(endpoint.endpoint);
    url.pathname = url.pathname.replace(/generations$/, "operation-status");
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + endpoint.apiKey,
        "Idempotency-Key": input.operationId,
      },
      body: JSON.stringify({
        model: input.modelId,
        size: input.size,
        quality: input.quality,
        image_quote_version: input.version,
        max_cost_usd: input.quotedCostMicros / 1_000_000,
      }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const payload = (await readImagePayload(response, 4096)) as {
      receipt?: Record<string, unknown>;
    } | null;
    const r = payload?.receipt;
    const u = r?.usage as Record<string, unknown> | null;
    if (
      !r ||
      typeof r.id !== "string" ||
      !/^gwi_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        r.id,
      ) ||
      response.headers.get("x-gateway-request-id") !== r.id ||
      r.operation_id !== input.operationId ||
      r.model !== input.modelId ||
      r.size !== input.size ||
      r.quality !== input.quality ||
      r.image_quote_version !== input.version ||
      r.quoted_cost_usd !== input.quotedCostMicros / 1_000_000 ||
      r.status !== "provider_refused_before_dispatch" ||
      u?.images !== 0 ||
      u?.cost_usd !== 0
    )
      return null;
    return { ...input, receiptId: r.id };
  } catch {
    return null;
  }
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
    size: params.verified.size,
    ...(params.verified.quality ? { quality: params.verified.quality } : {}),
  };
}
