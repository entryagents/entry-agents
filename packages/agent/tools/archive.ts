import { lookup } from "node:dns/promises";
import { deflateRawSync, gunzipSync, inflateRawSync } from "node:zlib";
import { tool } from "ai";
import { z } from "zod";
import { isAllowedWebUrl, isPrivateHost } from "./fetch";
import { getSandbox, shellEscape } from "./utils";

const MAX_ARCHIVE_DOWNLOAD_BYTES = 20 * 1024 * 1024; // 20 MB
const MAX_UNCOMPRESSED_ENTRY_BYTES = 10 * 1024 * 1024; // 10 MB zip-bomb cap
const MAX_EXTRACTED_TEXT_CHARS = 24_000;
const FETCH_TIMEOUT_MS = 30_000;

export type ZipEntrySummary = {
  path: string;
  compressedSize: number;
  uncompressedSize: number;
  compressionMethod: number;
  isDirectory: boolean;
};

type ParsedZipEntry = ZipEntrySummary & {
  localHeaderOffset: number;
};

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      return i;
    }
  }
  return -1;
}

export function listZipEntries(buf: Buffer): ParsedZipEntry[] {
  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive: End of Central Directory not found");
  }

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);

  const entries: ParsedZipEntry[] = [];
  let offset = centralDirOffset;

  for (let i = 0; i < entryCount; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      break;
    }
    const compressionMethod = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const fileNameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);

    const fileName = buf
      .subarray(offset + 46, offset + 46 + fileNameLen)
      .toString("utf8");

    entries.push({
      path: fileName,
      compressedSize,
      uncompressedSize,
      compressionMethod,
      isDirectory: fileName.endsWith("/"),
      localHeaderOffset,
    });

    offset += 46 + fileNameLen + extraLen + commentLen;
  }

  return entries;
}

export function extractZipEntry(buf: Buffer, entry: ParsedZipEntry): Buffer {
  if (entry.uncompressedSize > MAX_UNCOMPRESSED_ENTRY_BYTES) {
    throw new Error(
      `Entry '${entry.path}' exceeds 10 MB uncompressed safety limit (${entry.uncompressedSize} bytes)`,
    );
  }
  const lh = entry.localHeaderOffset;
  if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== 0x04034b50) {
    throw new Error(`Invalid local file header for '${entry.path}'`);
  }
  const fileNameLen = buf.readUInt16LE(lh + 26);
  const extraLen = buf.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + fileNameLen + extraLen;
  const compressed = buf.subarray(dataStart, dataStart + entry.compressedSize);

  if (entry.compressionMethod === 0) {
    return Buffer.from(compressed);
  }
  if (entry.compressionMethod === 8) {
    return inflateRawSync(compressed, {
      maxOutputLength: MAX_UNCOMPRESSED_ENTRY_BYTES,
    });
  }
  throw new Error(
    `Unsupported ZIP compression method ${entry.compressionMethod} for '${entry.path}'`,
  );
}

export function createZipBuffer(
  files: Array<{ path: string; data: Buffer }>,
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const cleanPath = file.path.replace(/^\/+/, "");
    const nameBuf = Buffer.from(cleanPath, "utf8");
    const crc = computeCrc32(file.data);
    const compressed = deflateRawSync(file.data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(file.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10); // deflate
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(file.data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // local header offset

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function isLikelyTextFile(path: string, data: Buffer): boolean {
  const lower = path.toLowerCase();
  if (
    /\.(txt|csv|tsv|json|jsonl|xml|html|htm|md|markdown|yaml|yml|toml|ini|cfg|log|sql|js|ts|tsx|jsx|py|rb|go|rs|java|c|cpp|h|css|scss|sh|svg)$/.test(
      lower,
    )
  ) {
    return true;
  }
  // Heuristic: check first 512 bytes for NUL bytes
  const sampleLen = Math.min(data.length, 512);
  for (let i = 0; i < sampleLen; i++) {
    if (data[i] === 0) return false;
  }
  return true;
}

async function fetchPublicArchiveBuffer(
  url: string,
  abortSignal?: AbortSignal,
): Promise<Buffer> {
  if (!isAllowedWebUrl(url)) {
    throw new Error("URL must use http(s) and a public host");
  }
  const parsed = new URL(url);
  const records = await lookup(parsed.hostname, { all: true });
  if (records.length === 0 || records.some((r) => isPrivateHost(r.address))) {
    throw new Error("URL resolves to a private or internal host");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const signal = abortSignal
    ? AbortSignal.any([abortSignal, controller.signal])
    : controller.signal;

  try {
    const response = await fetch(url, { signal, redirect: "follow" });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }
    const contentLengthHeader = response.headers.get("content-length");
    if (
      contentLengthHeader &&
      Number(contentLengthHeader) > MAX_ARCHIVE_DOWNLOAD_BYTES
    ) {
      await response.body?.cancel().catch(() => {});
      throw new Error(
        `Archive exceeds 20 MB sandbox-free limit (${contentLengthHeader} bytes). Use bash in a sandbox for larger archives.`,
      );
    }

    if (!response.body) {
      return Buffer.from(await response.arrayBuffer());
    }

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > MAX_ARCHIVE_DOWNLOAD_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error(
              "Archive exceeds 20 MB sandbox-free limit. Use bash in a sandbox for larger archives.",
            );
          }
          chunks.push(Buffer.from(value));
        }
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(timer);
  }
}

function inspectArchiveBuffer(
  buf: Buffer,
  options: {
    entryPaths?: string[];
    extractText?: boolean;
  },
) {
  // GZIP magic bytes: 0x1f 0x8b
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    const decompressed = gunzipSync(buf, {
      maxOutputLength: MAX_UNCOMPRESSED_ENTRY_BYTES,
    });
    const text = decompressed.toString("utf8");
    const truncated = text.length > MAX_EXTRACTED_TEXT_CHARS;
    return {
      format: "gzip" as const,
      compressedBytes: buf.length,
      uncompressedBytes: decompressed.length,
      entries: [
        {
          path: "(gzip payload)",
          compressedSize: buf.length,
          uncompressedSize: decompressed.length,
          compressionMethod: 8,
          isDirectory: false,
        },
      ],
      extracted: {
        "(gzip payload)": truncated
          ? text.slice(0, MAX_EXTRACTED_TEXT_CHARS)
          : text,
      },
      truncated,
    };
  }

  const entries = listZipEntries(buf);
  const extracted: Record<string, string> = {};
  let totalChars = 0;
  let truncated = false;

  const requestedSet = options.entryPaths?.length
    ? new Set(options.entryPaths)
    : null;

  if (requestedSet || options.extractText) {
    for (const entry of entries) {
      if (entry.isDirectory) continue;
      if (requestedSet && !requestedSet.has(entry.path)) continue;
      if (totalChars >= MAX_EXTRACTED_TEXT_CHARS) {
        truncated = true;
        break;
      }
      try {
        const data = extractZipEntry(buf, entry);
        if (!isLikelyTextFile(entry.path, data)) {
          extracted[entry.path] =
            `[binary file, ${data.length} bytes — not decoded as text]`;
          continue;
        }
        const text = data.toString("utf8");
        const remaining = MAX_EXTRACTED_TEXT_CHARS - totalChars;
        if (text.length > remaining) {
          extracted[entry.path] = text.slice(0, remaining);
          totalChars += remaining;
          truncated = true;
        } else {
          extracted[entry.path] = text;
          totalChars += text.length;
        }
      } catch (err) {
        extracted[entry.path] = `[extract error: ${
          err instanceof Error ? err.message : String(err)
        }]`;
      }
    }
  }

  return {
    format: "zip" as const,
    archiveBytes: buf.length,
    entryCount: entries.length,
    entries: entries.map(
      ({
        path,
        compressedSize,
        uncompressedSize,
        compressionMethod,
        isDirectory,
      }) => ({
        path,
        compressedSize,
        uncompressedSize,
        compressionMethod,
        isDirectory,
      }),
    ),
    ...(Object.keys(extracted).length > 0 ? { extracted } : {}),
    truncated,
  };
}

const archiveInputSchema = z.object({
  action: z
    .enum(["inspect_url", "inspect_base64", "create_zip"])
    .describe(
      "inspect_url: download & list/extract a .zip or .gz URL without a sandbox; inspect_base64: list/extract a base64 .zip/.gz; create_zip: build a .zip archive from files in memory.",
    ),
  url: z
    .string()
    .url()
    .optional()
    .describe("Public http(s) URL to a .zip or .gz file (for inspect_url)"),
  base64: z
    .string()
    .optional()
    .describe("Base64-encoded .zip or .gz archive (for inspect_base64)"),
  entryPaths: z
    .array(z.string())
    .optional()
    .describe(
      "Specific file paths inside the ZIP to extract as UTF-8 text (optional)",
    ),
  extractText: z
    .boolean()
    .optional()
    .describe(
      "When true, automatically extract text files (CSV, JSON, TXT, XML, etc.) up to 24 KB total",
    ),
  files: z
    .array(
      z.object({
        path: z.string().min(1),
        content: z.string(),
        encoding: z.enum(["utf8", "base64"]).optional(),
      }),
    )
    .optional()
    .describe("Files to bundle into the ZIP archive (for create_zip)"),
  saveToPath: z
    .string()
    .optional()
    .describe(
      "Optional workspace path to write the created ZIP if a sandbox is already active",
    ),
});

export type ArchiveToolInput = z.infer<typeof archiveInputSchema>;

export const archiveTool = tool({
  description:
    "Sandbox-free ZIP and GZIP tool. Download and inspect/extract .zip or .gz archives from URLs (up to 20 MB), inspect base64 archives, or create new .zip archives in memory — runs instantly on the host without booting a sandbox.",
  inputSchema: archiveInputSchema,
  execute: async (input, { abortSignal, experimental_context }) => {
    try {
      if (input.action === "inspect_url") {
        if (!input.url) {
          return {
            success: false,
            error: "url is required for action 'inspect_url'",
          };
        }
        const buf = await fetchPublicArchiveBuffer(input.url, abortSignal);
        const result = inspectArchiveBuffer(buf, {
          entryPaths: input.entryPaths,
          extractText: input.extractText ?? !input.entryPaths?.length,
        });
        return { success: true, ...result };
      }

      if (input.action === "inspect_base64") {
        if (!input.base64) {
          return {
            success: false,
            error: "base64 is required for action 'inspect_base64'",
          };
        }
        const buf = Buffer.from(input.base64, "base64");
        const result = inspectArchiveBuffer(buf, {
          entryPaths: input.entryPaths,
          extractText: input.extractText ?? !input.entryPaths?.length,
        });
        return { success: true, ...result };
      }

      // create_zip
      if (!input.files || input.files.length === 0) {
        return {
          success: false,
          error: "files array is required for action 'create_zip'",
        };
      }
      const zipBuf = createZipBuffer(
        input.files.map((f) => ({
          path: f.path,
          data: Buffer.from(
            f.content,
            f.encoding === "base64" ? "base64" : "utf8",
          ),
        })),
      );

      let savedTo: string | undefined;
      if (input.saveToPath) {
        const ctx = experimental_context as { sandbox?: unknown } | undefined;
        if (ctx?.sandbox) {
          try {
            const sandbox = await getSandbox(
              experimental_context,
              "archive_tool",
            );
            const res = await sandbox.exec(
              `printf %s ${shellEscape(zipBuf.toString("base64"))} | base64 -d > ${shellEscape(input.saveToPath)}`,
              sandbox.workingDirectory,
              10_000,
            );
            if (res.success) {
              savedTo = input.saveToPath;
            }
          } catch {
            // Non-fatal if sandbox isn't active
          }
        }
      }

      return {
        success: true,
        fileCount: input.files.length,
        totalBytes: zipBuf.length,
        base64: zipBuf.toString("base64"),
        ...(savedTo ? { savedTo } : {}),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  },
});
