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

  if (customUrl && customKey) {
    return {
      endpoint: customUrl.endsWith("/images/generations")
        ? customUrl
        : `${customUrl.replace(/\/$/, "")}/images/generations`,
      apiKey: customKey,
      model,
    };
  }

  const openaiKey = process.env.OPENAI_API_KEY?.trim();
  if (openaiKey) {
    return {
      endpoint: "https://api.openai.com/v1/images/generations",
      apiKey: openaiKey,
      model,
    };
  }

  const gatewayUrl = process.env.GATEWAY_BASE_URL?.trim();
  const gatewayKey = process.env.GATEWAY_API_KEY?.trim();
  if (gatewayUrl && gatewayKey) {
    return {
      endpoint: `${gatewayUrl.replace(/\/$/, "")}/images/generations`,
      apiKey: gatewayKey,
      model,
    };
  }

  return null;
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
    let detail = `HTTP ${response.status}`;
    try {
      const errBody = (await response.json()) as {
        error?: { message?: string } | string;
        message?: string;
      };
      if (typeof errBody.error === "string") {
        detail = errBody.error;
      } else if (errBody.error?.message) {
        detail = errBody.error.message;
      } else if (errBody.message) {
        detail = errBody.message;
      }
    } catch {
      // ignore non-JSON error body
    }
    throw new Error(
      `Image generation failed (${detail}). Ensure an image model is enabled on your configured provider or set OPENAI_API_KEY / IMAGE_GEN_API_URL.`,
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
