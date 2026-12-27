import { crc32 } from "node:zlib";
import type {
  GenerateImageAspectRatio,
  GenerateImageToolResult,
} from "@entry-agents/agent";

const ASPECT_RATIO_TO_SIZE: Record<GenerateImageAspectRatio, string> = {
  "1:1": "1024x1024",
  "16:9": "1536x1024",
  "4:3": "1536x1024",
  "9:16": "1024x1536",
  "3:4": "1024x1536",
};

interface ResolvedImageProvider {
  endpoint: string;
  apiKey: string;
  model: string;
}

function resolveImageProvider(): ResolvedImageProvider | null {
  const customUrl = process.env.IMAGE_GEN_API_URL?.trim();
  const customKey = process.env.IMAGE_GEN_API_KEY?.trim();
  const model = process.env.IMAGE_GEN_MODEL?.trim() || "gpt-image-1";

  // Partial dedicated configuration is an operator misconfiguration, not
  // permission to spend another provider's credits or send its key elsewhere.
  if (customUrl || customKey) {
    if (!customUrl || !customKey) return null;
    try {
      const endpoint = new URL(customUrl);
      if (
        !["http:", "https:"].includes(endpoint.protocol) ||
        endpoint.username ||
        endpoint.password
      )
        return null;
      const pathname = endpoint.pathname.replace(/\/+$/, "");
      endpoint.pathname = pathname.endsWith("/images/generations")
        ? pathname
        : `${pathname}/images/generations`;
      endpoint.hash = "";
      return { endpoint: endpoint.toString(), apiKey: customKey, model };
    } catch {
      return null;
    }
  }

  const openaiKey = process.env.OPENAI_API_KEY?.trim();
  if (openaiKey) {
    return {
      endpoint: "https://api.openai.com/v1/images/generations",
      apiKey: openaiKey,
      model,
    };
  }

  // Entry's language gateway supports chat/responses/messages/Gemini,
  // not /images/generations. Language credentials aren't image capability.
  return null;
}

/** Configuration-only capability check; never probes or spends inference. */
export function isImageGenerationConfigured(): boolean {
  return resolveImageProvider() !== null;
}

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 4096;
const MAX_IMAGE_PIXELS = 16 * 1024 * 1024;
const MAX_IMAGE_BASE64_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
const MAX_IMAGE_RESPONSE_BYTES = MAX_IMAGE_BASE64_CHARS + 64 * 1024;
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/** Read only a bounded provider response; never expose parse/transport details. */
async function readImagePayload(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Image provider returned an invalid response.");
  let finished = false;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    if (
      Number(response.headers.get("content-length")) > MAX_IMAGE_RESPONSE_BYTES
    )
      throw new Error("Image provider response exceeds the size limit.");
    while (true) {
      let part: Awaited<ReturnType<typeof reader.read>>;
      try {
        part = await reader.read();
      } catch {
        throw new Error("Image provider response was interrupted.");
      }
      if (part.done) {
        finished = true;
        break;
      }
      total += part.value.byteLength;
      if (total > MAX_IMAGE_RESPONSE_BYTES)
        throw new Error("Image provider response exceeds the size limit.");
      chunks.push(part.value);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new Error("Image provider returned an invalid JSON response.");
    }
  } finally {
    if (!finished) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function decodePng(value: unknown): Buffer | null {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > MAX_IMAGE_BASE64_CHARS ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value) ||
    value.length % 4 !== 0
  )
    return null;
  const bytes = Buffer.from(value, "base64");
  if (
    bytes.length > MAX_IMAGE_BYTES ||
    bytes.length < 33 ||
    !bytes.subarray(0, 8).equals(PNG_SIGNATURE) ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString("latin1", 12, 16) !== "IHDR"
  )
    return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (
    !width ||
    !height ||
    width > MAX_IMAGE_DIMENSION ||
    height > MAX_IMAGE_DIMENSION ||
    width * height > MAX_IMAGE_PIXELS
  )
    return null;
  // Validate complete chunk framing and integrity, not just the signature
  // and IHDR. This is deliberately not a full pixel decoder or inflate.
  let hasImageData = false;
  let inIdat = false;
  let pastIdat = false;
  for (let offset = PNG_SIGNATURE.length; offset < bytes.length; ) {
    if (bytes.length - offset < 12) return null;
    const length = bytes.readUInt32BE(offset);
    if (length > bytes.length - offset - 12) return null;
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) return null;
    const crcOffset = offset + 8 + length;
    if (
      crc32(bytes.subarray(offset + 4, crcOffset)) !==
      bytes.readUInt32BE(crcOffset)
    )
      return null;
    if (type === "IHDR" && offset !== PNG_SIGNATURE.length) return null;
    if (type === "IDAT") {
      if (pastIdat) return null;
      inIdat = true;
      hasImageData ||= length > 0;
    } else if (inIdat) {
      pastIdat = true;
      inIdat = false;
    }
    if (type === "IEND") {
      return length === 0 && hasImageData && crcOffset + 4 === bytes.length
        ? bytes
        : null;
    }
    offset = crcOffset + 4;
  }
  return null;
}

function trustedPublicBlobUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash ||
      !url.hostname.endsWith(".public.blob.vercel-storage.com")
    )
      return null;
    return url.toString();
  } catch {
    return null;
  }
}

function sanitizeBlobFilename(raw: string | undefined, prompt: string): string {
  const base = (raw?.trim() || prompt.slice(0, 40))
    .toLowerCase()
    .replace(/\.png$/i, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  return `${base || "image"}.png`;
}

async function uploadToVercelBlob(
  bytes: Uint8Array,
  filename: string,
): Promise<string | null> {
  const token = process.env.BLOB_READ_WRITE_TOKEN?.trim();
  if (!token) {
    return null;
  }

  try {
    const res = await fetch(
      `https://blob.vercel-storage.com/generated-images/${encodeURIComponent(filename)}`,
      {
        method: "PUT",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${token}`,
          "x-add-random-suffix": "1",
          "x-content-type": "image/png",
          "Content-Type": "image/png",
        },
        body: Buffer.from(bytes),
      },
    );
    if (!res.ok) {
      return null;
    }
    const data = (await res.json()) as { url?: string };
    return trustedPublicBlobUrl(data.url);
  } catch {
    return null;
  }
}

export async function generateImageAsset(params: {
  prompt: string;
  aspectRatio: GenerateImageAspectRatio;
  filename?: string;
}): Promise<GenerateImageToolResult> {
  const provider = resolveImageProvider();
  if (!provider) {
    throw new Error(
      "Image generation is not configured. Set OPENAI_API_KEY or IMAGE_GEN_API_URL + IMAGE_GEN_API_KEY in your environment.",
    );
  }

  const size = ASPECT_RATIO_TO_SIZE[params.aspectRatio] ?? "1024x1024";
  let response: Response;
  try {
    response = await fetch(provider.endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${provider.apiKey}`,
      },
      body: JSON.stringify({
        model: provider.model,
        prompt: params.prompt,
        size,
        n: 1,
      }),
    });
  } catch {
    // Some fetch errors include the request URL, credential query parameters
    // or raw transport details. Report only the failure category.
    throw new Error(
      "Image generation failed: unable to reach the configured image provider. No fallback provider was called.",
    );
  }

  if (!response.ok) {
    // Raw upstream messages may include credentials or private request
    // material. Preserve the actionable HTTP category, never echo them.
    await response.body?.cancel().catch(() => {});
    const detail =
      response.status === 404
        ? "The configured image endpoint or model is unavailable."
        : response.status === 401 || response.status === 403
          ? "The configured image provider rejected authentication or access."
          : response.status === 429
            ? "The configured image provider is rate limited or out of quota."
            : "The configured image provider rejected the request or is unavailable.";
    throw new Error(
      `Image generation failed (HTTP ${response.status}). ${detail} Ask the administrator to verify the image provider; no fallback provider was called.`,
    );
  }

  const payload = await readImagePayload(response);
  const first =
    typeof payload === "object" &&
    payload !== null &&
    "data" in payload &&
    Array.isArray(payload.data)
      ? payload.data[0]
      : null;
  if (!first || typeof first !== "object")
    throw new Error("Image provider returned an empty or invalid response.");

  // A provider-controlled URL is not authorization to fetch that resource.
  // The existing host-side web safety helper is not DNS-pinned. Until a
  // pinned, bounded image transport is available, require direct PNG bytes;
  // never fetch or render URL-only results (including private/redirecting
  // URLs). Ignore even public-looking provider URLs accompanying a PNG.
  if (!first.b64_json && first.url)
    throw new Error(
      "Image provider returned only a URL. Configure it to return base64 PNG bytes; remote image fetching is disabled for safety.",
    );

  const bytes = decodePng(first.b64_json);
  if (!bytes)
    throw new Error("Image provider returned invalid or oversized PNG data.");
  const base64 = bytes.toString("base64");
  const safeName = sanitizeBlobFilename(params.filename, params.prompt);
  const publicUrl =
    (await uploadToVercelBlob(bytes, safeName)) ??
    `data:image/png;base64,${base64}`;

  return {
    url: publicUrl,
    mimeType: "image/png",
    // Untrusted provider prose can echo request credentials or instructions.
    // The original prompt remains in the tool call; do not republish it.
    revisedPrompt: null,
    model: provider.model,
    base64,
  };
}
