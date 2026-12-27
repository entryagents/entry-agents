import "server-only";
import { createHash } from "node:crypto";
import {
  getR2Config,
  r2PresignUrl,
  type R2Config,
} from "@/lib/sandbox/r2-workspace";

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const SHA = /^[a-f0-9]{64}$/;

export interface ImageArtifactPointer {
  key: string;
  sha256: string;
  bytes: number;
}
export type ImageArtifactScope = { userId: string; operationId: string };

function getPrivateStorage(): R2Config | null {
  // The existing workspace bucket must be verified private before
  // activation. Require the HTTPS account API, not its public bucket URL.
  const config = getR2Config();
  if (!config) return null;
  try {
    const url = new URL(config.endpoint);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.port ||
      url.hostname !== `${config.accountId}.r2.cloudflarestorage.com` ||
      (url.pathname !== "/" && url.pathname !== "")
    )
      return null;
    return config;
  } catch {
    return null;
  }
}
export function isImageStorageConfigured(): boolean {
  return getPrivateStorage() !== null;
}

function sha(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}
function imageKey(scope: ImageArtifactScope, digest: string): string {
  return `generated-images/v1/${sha(scope.userId)}/${scope.operationId}/${digest}.png`;
}
export function isImageArtifactPointer(
  scope: ImageArtifactScope,
  pointer: ImageArtifactPointer,
): boolean {
  return (
    !!scope.userId &&
    SHA.test(scope.operationId) &&
    SHA.test(pointer.sha256) &&
    pointer.key === imageKey(scope, pointer.sha256) &&
    Number.isSafeInteger(pointer.bytes) &&
    pointer.bytes > 0 &&
    pointer.bytes <= MAX_IMAGE_BYTES
  );
}

async function readExact(
  config: R2Config,
  scope: ImageArtifactScope,
  pointer: ImageArtifactPointer,
): Promise<Buffer | null> {
  if (!isImageArtifactPointer(scope, pointer)) return null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let complete = false;
  try {
    const res = await fetch(
      r2PresignUrl({
        config,
        method: "GET",
        key: pointer.key,
        expiresSeconds: 60,
      }),
      {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!res.ok || !res.body) {
      void res.body?.cancel().catch(() => {});
      return null;
    }
    reader = res.body.getReader();
    const length = res.headers.get("content-length");
    if (
      length !== null &&
      (!/^\d+$/.test(length) || Number(length) !== pointer.bytes)
    )
      return null;
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const next = await reader.read();
      if (next.done) {
        complete = true;
        break;
      }
      total += next.value.byteLength;
      if (total > pointer.bytes) return null;
      chunks.push(next.value);
    }
    const bytes = Buffer.concat(chunks);
    return total === pointer.bytes && sha(bytes) === pointer.sha256
      ? bytes
      : null;
  } catch {
    return null;
  } finally {
    if (reader) {
      if (!complete) void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

/** Immutable digest-addressed bytes in the existing private R2 bucket.
 * A successful bounded exact read is evidence of availability. The signed
 * URL stays on the server and is never persisted or sent to a client. */
export function prepareImageArtifact(
  scope: ImageArtifactScope,
  bytes: Buffer,
): ImageArtifactPointer | null {
  if (
    !scope.userId ||
    !SHA.test(scope.operationId) ||
    !bytes.length ||
    bytes.length > MAX_IMAGE_BYTES
  )
    return null;
  const digest = sha(bytes);
  return { key: imageKey(scope, digest), sha256: digest, bytes: bytes.length };
}

export async function stageImageArtifact(
  scope: ImageArtifactScope,
  bytes: Buffer,
  pointer: ImageArtifactPointer,
): Promise<ImageArtifactPointer | null> {
  const config = getPrivateStorage();
  if (
    !config ||
    !scope.userId ||
    !SHA.test(scope.operationId) ||
    !bytes.length ||
    bytes.length > MAX_IMAGE_BYTES
  )
    return null;
  const expected = prepareImageArtifact(scope, bytes);
  if (
    !expected ||
    expected.key !== pointer.key ||
    expected.sha256 !== pointer.sha256 ||
    expected.bytes !== pointer.bytes
  )
    return null;
  try {
    const res = await fetch(
      r2PresignUrl({
        config,
        method: "PUT",
        key: pointer.key,
        expiresSeconds: 60,
      }),
      {
        method: "PUT",
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers: { "Content-Type": "image/png", "If-None-Match": "*" },
        body: new Uint8Array(bytes),
      },
    );
    void res.body?.cancel().catch(() => {});
  } catch {
    /* A lost PUT acknowledgement is not proof of absence. */
  }
  const readBack = await readExact(config, scope, pointer);
  return readBack?.equals(bytes) ? pointer : null;
}

export async function readImageArtifact(
  scope: ImageArtifactScope,
  pointer: ImageArtifactPointer,
): Promise<Buffer | null> {
  const config = getPrivateStorage();
  return config ? readExact(config, scope, pointer) : null;
}
