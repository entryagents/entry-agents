import "server-only";

import type { Sandbox } from "@entry-agents/sandbox";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { users } from "@/lib/db/schema";
import {
  buildWorkspaceArchiveKey,
  buildWorkspaceRestoreCommand,
  buildWorkspaceTarCommand,
  getR2Config,
  getR2WorkspaceUploadLimits,
  r2EnsureBucket,
  r2HeadObject,
  r2PresignUrl,
} from "./r2-workspace";

export const R2_SNAPSHOT_PREFIX = "r2:";

export function isR2SnapshotUrl(url: string | null | undefined): boolean {
  return typeof url === "string" && url.startsWith(R2_SNAPSHOT_PREFIX);
}

export function extractR2KeyFromSnapshotUrl(url: string): string {
  return url.slice(R2_SNAPSHOT_PREFIX.length);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function resolveUserPlanId(
  userId: string,
  explicitPlanId?: string | null,
): Promise<string | null> {
  if (explicitPlanId) return explicitPlanId;
  try {
    const [row] = await db
      .select({ plan: users.plan })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return row?.plan ?? null;
  } catch {
    return null;
  }
}

/**
 * Archives useful files in `sandbox.workingDirectory` and uploads the tarball
 * directly from the Boxd VM to Cloudflare R2 using a 10-minute presigned PUT
 * URL. Applies generous per-plan upload limits (250 MB Free up to 2 GB Scale)
 * with zero Vercel memory buffering and zero `ARG_MAX` limits.
 */
export async function saveSandboxWorkspaceToR2(params: {
  sandbox: Sandbox;
  userId: string;
  sessionId: string;
  projectId?: string | null;
  planId?: string | null;
}): Promise<{ snapshotUrl: string; bytes: number } | null> {
  const config = getR2Config();
  if (!config) return null;

  await r2EnsureBucket(config);

  const planId = await resolveUserPlanId(params.userId, params.planId);
  const limits = getR2WorkspaceUploadLimits(planId);

  const key = buildWorkspaceArchiveKey({
    userId: params.userId,
    sessionId: params.sessionId,
    projectId: params.projectId,
  });
  const putUrl = r2PresignUrl({
    config,
    method: "PUT",
    key,
    expiresSeconds: 600,
  });

  const tmpTar = `/tmp/.entry_r2_save_${Date.now()}.tar.gz`;
  const tarCmd = buildWorkspaceTarCommand(
    params.sandbox.workingDirectory,
    tmpTar,
    limits.maxSingleFileMb,
  );
  const limitMb = Math.round(limits.maxArchiveBytes / (1024 * 1024));
  const uploadCmd = [
    `trap 'rm -f ${shellQuote(tmpTar)}' EXIT`,
    tarCmd,
    `SIZE=$(wc -c < ${shellQuote(tmpTar)})`,
    `if [ "$SIZE" -gt ${limits.maxArchiveBytes} ]; then echo "Workspace archive ($SIZE bytes) exceeds ${limitMb} MB plan limit" >&2; exit 1; fi`,
    `curl -sfS -X PUT --upload-file ${shellQuote(tmpTar)} -H 'Content-Type: application/gzip' ${shellQuote(putUrl)}`,
    `printf '%s' "$SIZE"`,
  ].join(" && ");

  const res = await params.sandbox.exec(
    uploadCmd,
    params.sandbox.workingDirectory,
    limits.timeoutMs,
  );
  if (!res.success) {
    throw new Error(
      `Failed to stream workspace archive to R2: ${res.stderr || "unknown error"}`,
    );
  }

  const bytes = Number.parseInt((res.stdout ?? "").trim(), 10) || 0;
  return {
    snapshotUrl: `${R2_SNAPSHOT_PREFIX}${key}`,
    bytes,
  };
}

/**
 * Streams a workspace tarball directly from Cloudflare R2 into the Boxd VM
 * using a 10-minute presigned GET URL and extracts it into `workingDirectory`.
 * Handles multi-GB Scale workspaces with zero `ARG_MAX` or serverless memory limits.
 */
export async function restoreSandboxWorkspaceFromR2(params: {
  sandbox: Sandbox;
  snapshotUrl: string;
  expectedUserId: string;
}): Promise<{ restored: boolean; bytes: number }> {
  const config = getR2Config();
  if (!config || !isR2SnapshotUrl(params.snapshotUrl)) {
    return { restored: false, bytes: 0 };
  }

  const key = extractR2KeyFromSnapshotUrl(params.snapshotUrl);
  const safeExpectedUser = params.expectedUserId.replace(
    /[^a-zA-Z0-9_-]/g,
    "_",
  );
  const expectedPrefix = `workspaces/${safeExpectedUser}/`;
  if (!key.startsWith(expectedPrefix)) {
    throw new Error(
      `Refusing cross-user R2 workspace restore: key '${key}' does not belong to user '${safeExpectedUser}'`,
    );
  }

  const head = await r2HeadObject(config, key);
  if (!head.exists || head.bytes === 0) {
    return { restored: false, bytes: 0 };
  }

  const getUrl = r2PresignUrl({
    config,
    method: "GET",
    key,
    expiresSeconds: 600,
  });

  const tmpTar = `/tmp/.entry_r2_restore_${Date.now()}.tar.gz`;
  const restoreCmd = buildWorkspaceRestoreCommand(
    params.sandbox.workingDirectory,
    tmpTar,
  );
  const cmd = [
    `trap 'rm -f ${shellQuote(tmpTar)}' EXIT`,
    `curl -sfS -o ${shellQuote(tmpTar)} ${shellQuote(getUrl)}`,
    restoreCmd,
  ].join(" && ");

  const res = await params.sandbox.exec(
    cmd,
    params.sandbox.workingDirectory,
    240_000,
  );
  if (!res.success) {
    throw new Error(
      `Failed to stream/extract R2 workspace archive: ${res.stderr || "unknown error"}`,
    );
  }

  return { restored: true, bytes: head.bytes };
}
