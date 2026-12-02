import "server-only";

import type { Sandbox } from "@entry-agents/sandbox";
import {
  buildWorkspaceArchiveKey,
  buildWorkspaceRestoreCommand,
  buildWorkspaceTarCommand,
  getR2Config,
  MAX_WORKSPACE_ARCHIVE_BYTES,
  r2EnsureBucket,
  r2GetObject,
  r2PutObject,
} from "./r2-workspace";

export const R2_SNAPSHOT_PREFIX = "r2:";

export function isR2SnapshotUrl(url: string | null | undefined): boolean {
  return typeof url === "string" && url.startsWith(R2_SNAPSHOT_PREFIX);
}

export function extractR2KeyFromSnapshotUrl(url: string): string {
  return url.slice(R2_SNAPSHOT_PREFIX.length);
}

/**
 * Archives only useful files in `sandbox.workingDirectory` (excluding
 * node_modules, .next, .venv, target, build caches, and >25MB blobs) and
 * uploads the compressed tarball to Cloudflare R2 under a deterministic key.
 * Returns `r2:<key>` on success, or `null` if R2 is not configured.
 */
export async function saveSandboxWorkspaceToR2(params: {
  sandbox: Sandbox;
  userId: string;
  sessionId: string;
  projectId?: string | null;
}): Promise<{ snapshotUrl: string; bytes: number } | null> {
  const config = getR2Config();
  if (!config) return null;

  await r2EnsureBucket(config);

  const tmpTar = `/tmp/.entry_r2_save_${Date.now()}.tar.gz`;
  const tarCmd = buildWorkspaceTarCommand(
    params.sandbox.workingDirectory,
    tmpTar,
  );
  const packRes = await params.sandbox.exec(
    `${tarCmd} && base64 -w 0 ${tmpTar}; ec=$?; rm -f ${tmpTar}; exit $ec`,
    params.sandbox.workingDirectory,
    30_000,
  );
  if (!packRes.success || !packRes.stdout) {
    throw new Error(
      `Failed to archive workspace: ${packRes.stderr || "empty output"}`,
    );
  }

  const tarBuffer = Buffer.from(packRes.stdout.trim(), "base64");
  if (tarBuffer.byteLength === 0) {
    return null;
  }
  if (tarBuffer.byteLength > MAX_WORKSPACE_ARCHIVE_BYTES) {
    throw new Error(
      `Workspace archive (${tarBuffer.byteLength} bytes) exceeds 100 MB limit`,
    );
  }

  const key = buildWorkspaceArchiveKey({
    userId: params.userId,
    sessionId: params.sessionId,
    projectId: params.projectId,
  });
  await r2PutObject(config, key, tarBuffer);

  return {
    snapshotUrl: `${R2_SNAPSHOT_PREFIX}${key}`,
    bytes: tarBuffer.byteLength,
  };
}

/**
 * Downloads a workspace tarball from Cloudflare R2 and extracts it into
 * `sandbox.workingDirectory`.
 */
export async function restoreSandboxWorkspaceFromR2(params: {
  sandbox: Sandbox;
  snapshotUrl: string;
}): Promise<{ restored: boolean; bytes: number }> {
  const config = getR2Config();
  if (!config || !isR2SnapshotUrl(params.snapshotUrl)) {
    return { restored: false, bytes: 0 };
  }

  const key = extractR2KeyFromSnapshotUrl(params.snapshotUrl);
  const tarBuffer = await r2GetObject(config, key);
  if (!tarBuffer || tarBuffer.byteLength === 0) {
    return { restored: false, bytes: 0 };
  }

  const tmpTar = `/tmp/.entry_r2_restore_${Date.now()}.tar.gz`;
  const b64 = tarBuffer.toString("base64");
  const restoreCmd = buildWorkspaceRestoreCommand(
    params.sandbox.workingDirectory,
    tmpTar,
  );
  const res = await params.sandbox.exec(
    `printf '%s' '${b64}' | base64 -d > ${tmpTar} && ${restoreCmd}; ec=$?; rm -f ${tmpTar}; exit $ec`,
    params.sandbox.workingDirectory,
    30_000,
  );
  if (!res.success) {
    throw new Error(
      `Failed to extract R2 workspace archive: ${res.stderr || "unknown error"}`,
    );
  }

  return { restored: true, bytes: tarBuffer.byteLength };
}
