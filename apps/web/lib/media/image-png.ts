import { crc32 } from "node:zlib";

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 4096;
const MAX_IMAGE_PIXELS = 16 * 1024 * 1024;
const MAX_IMAGE_BASE64_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
const MAX_IMAGE_RESPONSE_BYTES = MAX_IMAGE_BASE64_CHARS + 64 * 1024;
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/** Read only a bounded provider response; never expose parse/transport details. */
export async function readImagePayload(
  response: Response,
  byteLimit = MAX_IMAGE_RESPONSE_BYTES,
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Image provider returned an invalid response.");
  let finished = false;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    if (Number(response.headers.get("content-length")) > byteLimit)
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
      if (total > byteLimit)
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

export function decodePng(value: unknown): Buffer | null {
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
