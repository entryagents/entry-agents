import { createHash, createHmac } from "node:crypto";
import {
  request as requestHttp,
  type ClientRequest,
  type IncomingMessage,
} from "node:http";
import { request as requestHttps } from "node:https";

export const DEFAULT_R2_BUCKET = "entry-workspaces";
export const MAX_WORKSPACE_ARCHIVE_BYTES = 250 * 1024 * 1024; // 250 MB default (free tier)
export const MAX_SINGLE_FILE_SIZE_MB = 50; // 50 MB default single-file cap (free tier)

export interface R2WorkspaceUploadLimits {
  maxArchiveBytes: number;
  maxSingleFileMb: number;
  timeoutMs: number;
}

const MB = 1024 * 1024;

/**
 * Generous per-session Cloudflare R2 workspace archive limits by billing plan:
 * - Free:    250 MB archive /  50 MB single file / 120s timeout
 * - Sprint:  500 MB archive / 100 MB single file / 180s timeout
 * - Builder:   1 GB archive / 250 MB single file / 240s timeout
 * - Scale:     2 GB archive / 500 MB single file / 300s timeout
 */
export function getR2WorkspaceUploadLimits(
  planId?: string | null,
): R2WorkspaceUploadLimits {
  const normalized = (planId ?? "").trim().toLowerCase();
  if (normalized.startsWith("scale")) {
    return {
      maxArchiveBytes: 2048 * MB,
      maxSingleFileMb: 500,
      timeoutMs: 300_000,
    };
  }
  if (normalized.startsWith("builder") || normalized === "pro") {
    return {
      maxArchiveBytes: 1024 * MB,
      maxSingleFileMb: 250,
      timeoutMs: 240_000,
    };
  }
  if (normalized.startsWith("sprint") || normalized === "starter") {
    return {
      maxArchiveBytes: 500 * MB,
      maxSingleFileMb: 100,
      timeoutMs: 180_000,
    };
  }
  return {
    maxArchiveBytes: MAX_WORKSPACE_ARCHIVE_BYTES,
    maxSingleFileMb: MAX_SINGLE_FILE_SIZE_MB,
    timeoutMs: 120_000,
  };
}

/**
 * Reproducible dependency, build-cache, and OS noise patterns excluded when
 * archiving a sandbox workspace to Cloudflare R2.
 *
 * Intentionally NEVER excludes:
 * - .env / .env.* / dotfiles (.gitignore, .eslintrc, .prettierrc, etc.)
 * - Lockfiles (pnpm-lock.yaml, package-lock.json, bun.lock, Cargo.lock, uv.lock, go.sum)
 * - Source code, configs, docs, scripts, SQLite DBs, generated PDFs/CSVs/images
 */
export const WORKSPACE_EXCLUDE_PATTERNS = [
  "node_modules",
  "*/node_modules",
  ".pnpm-store",
  "*/.pnpm-store",
  ".yarn/cache",
  "*/.yarn/cache",
  ".venv",
  "*/.venv",
  "venv",
  "*/venv",
  "__pycache__",
  "*/__pycache__",
  ".pytest_cache",
  "*/.pytest_cache",
  ".mypy_cache",
  "*/.mypy_cache",
  ".ruff_cache",
  "*/.ruff_cache",
  ".next",
  "*/.next",
  ".nuxt",
  "*/.nuxt",
  ".turbo",
  "*/.turbo",
  ".parcel-cache",
  "*/.parcel-cache",
  ".vite",
  "*/.vite",
  ".cache",
  "*/.cache",
  ".svelte-kit",
  "*/.svelte-kit",
  ".astro",
  "*/.astro",
  ".vercel",
  "*/.vercel",
  "dist",
  "*/dist",
  "build",
  "*/build",
  "out",
  "coverage",
  "*/coverage",
  ".nyc_output",
  "*/.nyc_output",
  "target/debug",
  "*/target/debug",
  "target/release",
  "*/target/release",
  "vendor/bundle",
  "*/vendor/bundle",
  ".gradle",
  "*/.gradle",
  ".DS_Store",
  "*/.DS_Store",
  "Thumbs.db",
  "*.swp",
  "*.tmp",
] as const;

export type R2Config = {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  endpoint: string;
};

export function getR2Config(
  env: Record<string, string | undefined> = process.env,
): R2Config | null {
  const accountId = env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim();
  if (!accountId || !accessKeyId || !secretAccessKey) {
    return null;
  }
  const bucket = env.R2_BUCKET_NAME?.trim() || DEFAULT_R2_BUCKET;
  const endpoint =
    env.R2_ENDPOINT?.trim() || `https://${accountId}.r2.cloudflarestorage.com`;
  return { accountId, accessKeyId, secretAccessKey, bucket, endpoint };
}

export function isR2WorkspaceConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return getR2Config(env) !== null;
}

/**
 * Deterministic R2 object key so every save overwrites in place (zero duplicate
 * snapshots, zero orphaned versions).
 */
export function buildWorkspaceArchiveKey(params: {
  userId: string;
  sessionId: string;
  projectId?: string | null;
}): string {
  const safeUser = params.userId.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (params.projectId) {
    const safeProject = params.projectId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return `workspaces/${safeUser}/projects/${safeProject}/workspace.tar.gz`;
  }
  const safeSession = params.sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `workspaces/${safeUser}/sessions/${safeSession}/workspace.tar.gz`;
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function signR2Request(params: {
  config: R2Config;
  method: "GET" | "PUT" | "HEAD" | "DELETE";
  path: string;
  query?: Record<string, string>;
  body?: Uint8Array;
  contentType?: string;
  now?: Date;
}): { url: string; headers: Record<string, string> } {
  const now = params.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const region = "auto";
  const service = "s3";

  const baseUrl = new URL(params.config.endpoint);
  const host = baseUrl.host;
  const canonicalUri = params.path
    .split("/")
    .map((seg) => encodeRfc3986(seg))
    .join("/");

  const queryEntries = Object.entries(params.query ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const canonicalQuery = queryEntries
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join("&");

  const payloadHash = sha256Hex(params.body ?? new Uint8Array(0));
  const headersToSign: Record<string, string> = {
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (params.contentType) {
    headersToSign["content-type"] = params.contentType;
  }

  const sortedHeaderKeys = Object.keys(headersToSign).sort();
  const canonicalHeaders = sortedHeaderKeys
    .map((k) => `${k}:${headersToSign[k]!.trim()}\n`)
    .join("");
  const signedHeaders = sortedHeaderKeys.join(";");

  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${params.config.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning)
    .update(stringToSign, "utf8")
    .digest("hex");

  const authorization = `AWS4-HMAC-SHA256 Credential=${params.config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const url = `${baseUrl.origin}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ""}`;
  return {
    url,
    headers: {
      ...headersToSign,
      authorization,
    },
  };
}

/**
 * Generates a short-lived AWS SigV4 presigned URL (default 5 minutes) so a
 * Boxd VM can stream arbitrarily large workspaces (150 MB+) directly to/from
 * Cloudflare R2 via `curl` without buffering through Vercel serverless memory
 * or hitting Linux `ARG_MAX` limits.
 */
export function r2PresignUrl(params: {
  config: R2Config;
  method: "GET" | "PUT";
  key: string;
  expiresSeconds?: number;
  /** Bind the create-once condition to the signature; only valid for PUT. */
  putIfAbsent?: boolean;
  /** Write identity bound to conditional PUT; never accepted on read URLs. */
  writeId?: string;
  now?: Date;
}): string {
  if (params.putIfAbsent && params.method !== "PUT")
    throw new Error("Conditional create is only valid for PUT");
  if (
    params.writeId !== undefined &&
    (params.method !== "PUT" ||
      !params.putIfAbsent ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
        params.writeId,
      ))
  )
    throw new Error("Write identity requires a conditional PUT and UUID");
  const now = params.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const region = "auto";
  const service = "s3";
  const expires = Math.max(60, Math.min(3600, params.expiresSeconds ?? 300));

  const baseUrl = new URL(params.config.endpoint);
  const host = baseUrl.host;
  const path = `/${params.config.bucket}/${params.key}`;
  const canonicalUri = path
    .split("/")
    .map((seg) => encodeRfc3986(seg))
    .join("/");

  const signedHeaders = params.putIfAbsent
    ? "host;if-none-match" + (params.writeId ? ";x-amz-meta-write-id" : "")
    : "host";
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const queryParams: Record<string, string> = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${params.config.accessKeyId}/${credentialScope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(expires),
    "X-Amz-SignedHeaders": signedHeaders,
  };

  const canonicalQuery = Object.entries(queryParams)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join("&");

  const canonicalHeaders =
    `host:${host}\n` +
    (params.putIfAbsent ? "if-none-match:*\n" : "") +
    (params.writeId ? `x-amz-meta-write-id:${params.writeId}\n` : "");
  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${params.config.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning)
    .update(stringToSign, "utf8")
    .digest("hex");

  return `${baseUrl.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

export async function r2EnsureBucket(config: R2Config): Promise<void> {
  const head = signR2Request({
    config,
    method: "HEAD",
    path: `/${config.bucket}`,
  });
  const headRes = await fetch(head.url, {
    method: "HEAD",
    headers: head.headers,
  });
  if (headRes.ok || headRes.status === 403) return;

  const put = signR2Request({
    config,
    method: "PUT",
    path: `/${config.bucket}`,
  });
  const putRes = await fetch(put.url, {
    method: "PUT",
    headers: put.headers,
  });
  if (!putRes.ok && putRes.status !== 409 && putRes.status !== 403) {
    throw new Error(
      `R2 create bucket '${config.bucket}' failed: HTTP ${putRes.status} ${await putRes.text()}`,
    );
  }
}

export async function r2PutObject(
  config: R2Config,
  key: string,
  body: Uint8Array,
  contentType = "application/gzip",
  maxArchiveBytes = MAX_WORKSPACE_ARCHIVE_BYTES,
): Promise<{ key: string; bytes: number; etag: string | null }> {
  if (body.byteLength > maxArchiveBytes) {
    const limitMb = Math.round(maxArchiveBytes / (1024 * 1024));
    throw new Error(
      `Workspace archive (${body.byteLength} bytes) exceeds ${limitMb} MB plan cap`,
    );
  }
  const signed = signR2Request({
    config,
    method: "PUT",
    path: `/${config.bucket}/${key}`,
    body,
    contentType,
  });
  const res = await fetch(signed.url, {
    method: "PUT",
    headers: signed.headers,
    body: Buffer.from(body),
  });
  if (!res.ok) {
    throw new Error(
      `R2 PUT '${key}' failed: HTTP ${res.status} ${await res.text()}`,
    );
  }
  return {
    key,
    bytes: body.byteLength,
    etag: res.headers.get("etag"),
  };
}

export async function r2GetObject(
  config: R2Config,
  key: string,
): Promise<Buffer | null> {
  const signed = signR2Request({
    config,
    method: "GET",
    path: `/${config.bucket}/${key}`,
  });
  const res = await fetch(signed.url, {
    method: "GET",
    headers: signed.headers,
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(
      `R2 GET '${key}' failed: HTTP ${res.status} ${await res.text()}`,
    );
  }
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Authenticate an existing archive without loading it into Vercel memory.
 * A HEAD length is only a size hint, not evidence that the stored bytes
 * still match a previously recorded checksum.
 */
export async function r2VerifyObjectDigest(
  config: R2Config,
  key: string,
  expectedBytes: number,
  expectedSha256: string,
  expectedWriteId?: string,
): Promise<boolean> {
  if (
    !Number.isSafeInteger(expectedBytes) ||
    expectedBytes <= 0 ||
    expectedBytes > 2_147_483_647 ||
    !/^[a-f0-9]{64}$/.test(expectedSha256)
  )
    return false;

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let complete = false;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 240_000);
  try {
    const signed = signR2Request({
      config,
      method: "GET",
      path: `/${config.bucket}/${key}`,
    });
    const res = await fetch(signed.url, {
      method: "GET",
      headers: signed.headers,
      redirect: "error",
      signal: abort.signal,
    });
    if (!res.body) return false;
    reader = res.body.getReader();
    if (
      res.status !== 200 ||
      (expectedWriteId &&
        res.headers.get("x-amz-meta-write-id") !== expectedWriteId)
    )
      return false;
    const length = res.headers.get("content-length");
    if (
      length !== null &&
      (!/^\d+$/.test(length) || Number(length) !== expectedBytes)
    )
      return false;

    const hash = createHash("sha256");
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        complete = true;
        break;
      }
      bytes += value.byteLength;
      if (bytes > expectedBytes) return false;
      hash.update(value);
    }
    return bytes === expectedBytes && hash.digest("hex") === expectedSha256;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    if (!complete) {
      abort.abort();
      await reader?.cancel().catch(() => undefined);
    }
    reader?.releaseLock();
  }
}

/** Dormant personal-checkpoint transport. Bun 1.3.12 fetch can keep
 * draining a response after AbortSignal and reader cancellation. A dedicated
 * HTTP(S) request has an explicitly destroyable socket and no pooled agent.
 * Keep the existing fetch verifier unchanged for its live legacy callers. */
export async function r2VerifyObjectDigestBoundedTransport(
  config: R2Config,
  key: string,
  expectedBytes: number,
  expectedSha256: string,
  expectedWriteId: string,
  timeoutMs = 240_000,
): Promise<boolean> {
  if (
    process.release.name !== "node" ||
    process.versions.node.split(".")[0] !== "24" ||
    process.versions.bun !== undefined ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 240_000 ||
    !Number.isSafeInteger(expectedBytes) ||
    expectedBytes <= 0 ||
    expectedBytes > 2_147_483_647 ||
    typeof expectedSha256 !== "string" ||
    expectedSha256.length !== 64 ||
    /[^a-f0-9]/.test(expectedSha256) ||
    typeof expectedWriteId !== "string" ||
    expectedWriteId.length === 0
  )
    return false;
  try {
    const signed = signR2Request({
      config,
      method: "GET",
      path: `/${config.bucket}/${key}`,
    });
    const url = new URL(signed.url);
    const request =
      url.protocol === "https:"
        ? requestHttps
        : url.protocol === "http:" && url.hostname === "127.0.0.1"
          ? requestHttp
          : null;
    if (!request) return false;
    const completion = Promise.withResolvers<boolean>();
    let settled = false;
    let req: ClientRequest | undefined;
    let res: IncomingMessage | undefined;
    const finish = (valid: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Destroy the actual per-request socket through both handles, not a
      // high-level stream wrapper which might leave the transport draining.
      let result = valid;
      const responseSocket = res?.socket;
      const requestSocket = req?.socket;
      for (const destroy of [
        () => responseSocket?.destroy(),
        () => requestSocket?.destroy(),
        () => res?.destroy(),
        () => req?.destroy(),
      ]) {
        try {
          destroy();
        } catch {
          result = false;
        }
      }
      completion.resolve(result);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    try {
      req = request(
        url,
        {
          method: "GET",
          headers: signed.headers,
          agent: false,
          ...(url.protocol === "https:" ? { rejectUnauthorized: true } : {}),
        },
        (response) => {
          res = response;
          response.on("error", () => finish(false));
          response.on("aborted", () => finish(false));
          response.on("close", () => finish(false));
          if (settled) {
            response.destroy();
            return;
          }
          const length = response.headers["content-length"];
          if (
            response.statusCode !== 200 ||
            response.headers["x-amz-meta-write-id"] !== expectedWriteId ||
            (length !== undefined &&
              (typeof length !== "string" ||
                !/^\d+$/.test(length) ||
                Number(length) !== expectedBytes))
          ) {
            finish(false);
            return;
          }
          let bytes = 0;
          const hash = createHash("sha256");
          response.on("data", (value: Uint8Array) => {
            if (settled) return;
            if (!(value instanceof Uint8Array)) {
              finish(false);
              return;
            }
            bytes += value.byteLength;
            if (bytes > expectedBytes) {
              finish(false);
              return;
            }
            hash.update(value);
          });
          response.on("end", () => {
            if (settled) return;
            finish(
              response.complete &&
                bytes === expectedBytes &&
                hash.digest("hex") === expectedSha256,
            );
          });
        },
      );
      req.on("error", () => finish(false));
      req.end();
    } catch {
      finish(false);
    }
    return await completion.promise;
  } catch {
    return false;
  }
}

export async function r2HeadObject(
  config: R2Config,
  key: string,
  options?: { signal: AbortSignal },
): Promise<{
  exists: boolean;
  bytes: number;
  lastModified: string | null;
  writeId?: string;
}> {
  const signed = signR2Request({
    config,
    method: "HEAD",
    path: `/${config.bucket}/${key}`,
  });
  const res = await fetch(signed.url, {
    method: "HEAD",
    headers: signed.headers,
    ...(options ? { signal: options.signal, redirect: "error" as const } : {}),
  });
  if (res.status === 404) {
    return { exists: false, bytes: 0, lastModified: null };
  }
  if (!res.ok) {
    throw new Error(`R2 HEAD '${key}' failed: HTTP ${res.status}`);
  }
  return {
    exists: true,
    bytes: Number(res.headers.get("content-length") ?? "0"),
    lastModified: res.headers.get("last-modified"),
    ...(res.headers.get("x-amz-meta-write-id")
      ? { writeId: res.headers.get("x-amz-meta-write-id")! }
      : {}),
  };
}

export async function r2DeleteObject(
  config: R2Config,
  key: string,
): Promise<void> {
  const signed = signR2Request({
    config,
    method: "DELETE",
    path: `/${config.bucket}/${key}`,
  });
  const res = await fetch(signed.url, {
    method: "DELETE",
    headers: signed.headers,
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(
      `R2 DELETE '${key}' failed: HTTP ${res.status} ${await res.text()}`,
    );
  }
}

export async function r2ListObjects(
  config: R2Config,
  prefix = "workspaces/",
  maxPages = 1,
): Promise<Array<{ key: string; bytes: number; lastModified: string | null }>> {
  const results: Array<{
    key: string;
    bytes: number;
    lastModified: string | null;
  }> = [];
  const unescape = (s: string) =>
    s
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'");
  let continuation: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const signed = signR2Request({
      config,
      method: "GET",
      path: `/${config.bucket}`,
      query: {
        "list-type": "2",
        prefix,
        ...(continuation ? { "continuation-token": continuation } : {}),
      },
    });
    const res = await fetch(signed.url, {
      method: "GET",
      headers: signed.headers,
    });
    if (!res.ok) throw new Error(`R2 LIST failed: HTTP ${res.status}`);
    const xml = await res.text();
    for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const block = match[1] ?? "";
      const key = block.match(/<Key>([^<]+)<\/Key>/)?.[1];
      if (key)
        results.push({
          key: unescape(key),
          bytes: Number(block.match(/<Size>(\d+)<\/Size>/)?.[1] ?? "0"),
          lastModified:
            block.match(/<LastModified>([^<]+)<\/LastModified>/)?.[1] ?? null,
        });
    }
    if (!/<IsTruncated>true<\/IsTruncated>/i.test(xml)) return results;
    const token = xml.match(
      /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/,
    )?.[1];
    if (!token)
      throw new Error("R2 truncated listing has no continuation token");
    continuation = unescape(token);
  }
  // Preserve existing callers' one-page listing, but GC demands a complete inventory.
  if (maxPages > 1)
    throw new Error("R2 listing limit exceeded; refusing incomplete GC");
  return results;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Builds a shell command that archives ONLY useful workspace files from `workDir`
 * into `outTarGzPath`, skipping reproducible dependency/build caches and files
 * larger than MAX_SINGLE_FILE_SIZE_MB.
 */
export function buildWorkspaceTarCommand(
  workDir: string,
  outTarGzPath: string,
  maxSingleFileMb = MAX_SINGLE_FILE_SIZE_MB,
): string {
  const excludeFlags = WORKSPACE_EXCLUDE_PATTERNS.map(
    (p) => `--exclude=${shellQuote(p)}`,
  ).join(" ");
  // Find oversized files (> maxSingleFileMb) dynamically so accidental multi-GB
  // dumps are skipped without losing source files, videos, PDFs, or SQLite DBs.
  return [
    `mkdir -p ${shellQuote(workDir)}`,
    `cd ${shellQuote(workDir)}`,
    `EXFILE="$(mktemp /tmp/.r2_exclude_XXXXXX)"`,
    `find . -type f -size +${maxSingleFileMb}M -print | sed 's|^\\./||' > "$EXFILE" 2>/dev/null || true`,
    `(tar -czf ${shellQuote(outTarGzPath)} ${excludeFlags} --exclude-from="$EXFILE" .; rc=$?; rm -f "$EXFILE"; exit $rc)`,
  ].join(" && ");
}

export function buildWorkspaceRestoreCommand(
  workDir: string,
  inTarGzPath: string,
): string {
  return `mkdir -p ${shellQuote(workDir)} && tar -xzf ${shellQuote(inTarGzPath)} -C ${shellQuote(workDir)}`;
}
