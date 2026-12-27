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
    return typeof data.url === "string" && data.url.length > 0
      ? data.url
      : null;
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
  const response = await fetch(provider.endpoint, {
    method: "POST",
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

  const payload = (await response.json()) as {
    data?: Array<{
      b64_json?: string;
      url?: string;
      revised_prompt?: string;
    }>;
  };

  const first = payload.data?.[0];
  if (!first || (!first.b64_json && !first.url)) {
    throw new Error("Image provider returned an empty response.");
  }

  let base64 = first.b64_json ?? null;
  let publicUrl = first.url ?? null;

  if (!base64 && publicUrl) {
    try {
      const imgRes = await fetch(publicUrl);
      if (imgRes.ok) {
        const arrBuf = await imgRes.arrayBuffer();
        base64 = Buffer.from(arrBuf).toString("base64");
      }
    } catch {
      // Keep provider URL if fetching bytes fails.
    }
  }

  if (base64) {
    const safeName = sanitizeBlobFilename(params.filename, params.prompt);
    const blobUrl = await uploadToVercelBlob(
      Buffer.from(base64, "base64"),
      safeName,
    );
    if (blobUrl) {
      publicUrl = blobUrl;
    } else if (!publicUrl) {
      publicUrl = `data:image/png;base64,${base64}`;
    }
  }

  if (!publicUrl) {
    throw new Error("Unable to resolve generated image URL.");
  }

  return {
    url: publicUrl,
    mimeType: "image/png",
    revisedPrompt: first.revised_prompt ?? null,
    model: provider.model,
    base64,
  };
}
