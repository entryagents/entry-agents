/** Provider-attributed image results. No fetching or arbitrary URL proxy.
 * This syntactic URL policy is not a DNS/transport safety assertion. Browser
 * previews are anonymous, no-referrer and may fail CORS/hotlink checks. */
export const MAX_WEB_IMAGE_RESULTS = 8;
export type WebImageResult = {
  imageUrl: string;
  sourcePageUrl: string;
  sourceTitle: string;
  alt?: string;
};

export function publicImageSourceUrl(
  value: unknown,
  raster = false,
): string | undefined {
  if (
    typeof value !== "string" ||
    value.length > 2048 ||
    !value.startsWith("https://")
  )
    return undefined;
  try {
    const url = new URL(value);
    // Disallow literal IPv4/IPv6, ports, internal-looking/single-label hosts,
    // userinfo and obvious credentials. No network requests occur here.
    if (
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      !/^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(url.hostname) ||
      /\.(?:local|localhost|internal|home|lan|test|invalid|arpa|onion)$/i.test(
        url.hostname,
      )
    )
      return undefined;
    if (
      [...url.searchParams.keys()].some((key) =>
        /^(?:token|access_token|oauth_token|auth_token|api_key|apikey|auth|authorization|signature|sig|credential|key|accesskeyid|x-amz-.*|x-goog-.*)$/i.test(
          key,
        ),
      )
    )
      return undefined;
    if (raster && !/\.(?:png|jpe?g|gif|webp|avif)$/i.test(url.pathname))
      return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

/** A source must be a page, not a direct raster image URL. */
export function publicImagePageUrl(value: unknown): string | undefined {
  const url = publicImageSourceUrl(value);
  return url && !publicImageSourceUrl(url, true) ? url : undefined;
}

/** Client-side opt-in preview must not attach first-party Entry credentials. */
export function isExternalImagePreviewUrl(
  value: unknown,
  browserOrigin: string | undefined,
): boolean {
  const src = publicImageSourceUrl(value, true);
  return Boolean(src && browserOrigin && new URL(src).origin !== browserOrigin);
}

/** Explicit Exa /search extras: richImageLinks {url,alt} and imageLinks string[];
 * result.image is merely page preview metadata, never an image-search result. */
export function parseExaImageResults(
  payload: unknown,
  sensitive: (text: string) => boolean,
): WebImageResult[] {
  if (
    !payload ||
    typeof payload !== "object" ||
    !("results" in payload) ||
    !Array.isArray(payload.results)
  )
    return [];
  const output: WebImageResult[] = [];
  const seen = new Set<string>();
  for (const result of payload.results.slice(0, 8)) {
    if (
      !result ||
      typeof result !== "object" ||
      typeof result.url !== "string" ||
      sensitive(result.url)
    )
      continue;
    const sourcePageUrl = publicImagePageUrl(result.url);
    if (!sourcePageUrl || !result.extras || typeof result.extras !== "object")
      continue;
    const sourceTitle =
      typeof result.title === "string" &&
      result.title.trim() &&
      !sensitive(result.title)
        ? result.title.slice(0, 180)
        : new URL(sourcePageUrl).hostname;
    const rich = Array.isArray(result.extras.richImageLinks)
      ? result.extras.richImageLinks.slice(0, 12)
      : [];
    const plain = Array.isArray(result.extras.imageLinks)
      ? result.extras.imageLinks.slice(0, 12).map((url: unknown) => ({ url }))
      : [];
    for (const candidate of [...rich, ...plain]) {
      if (
        !candidate ||
        typeof candidate !== "object" ||
        typeof candidate.url !== "string" ||
        sensitive(candidate.url)
      )
        continue;
      const imageUrl = publicImageSourceUrl(candidate.url, true);
      if (!imageUrl || seen.has(imageUrl)) continue;
      seen.add(imageUrl);
      const alt =
        typeof candidate.alt === "string" &&
        candidate.alt.trim() &&
        !sensitive(candidate.alt)
          ? candidate.alt.slice(0, 200)
          : undefined;
      output.push({
        imageUrl,
        sourcePageUrl,
        sourceTitle,
        ...(alt ? { alt } : {}),
      });
      if (output.length >= MAX_WEB_IMAGE_RESULTS) return output;
    }
  }
  return output;
}
