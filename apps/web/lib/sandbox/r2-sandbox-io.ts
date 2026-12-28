import "server-only";

import { buildVerifiedArchiveCommand } from "./verified-archive-command";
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
  r2VerifyObjectDigest,
} from "./r2-workspace";

export const R2_SNAPSHOT_PREFIX = "r2:";

export function isR2SnapshotUrl(url: string | null | undefined): boolean {
  return typeof url === "string" && url.startsWith(R2_SNAPSHOT_PREFIX);
}

export function extractR2KeyFromSnapshotUrl(url: string): string {
  return url.slice(R2_SNAPSHOT_PREFIX.length).split("#sha256=")[0]!;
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
    ...(params.snapshotUrl.includes("/verified/")
      ? [
          `test $(sha256sum ${shellQuote(tmpTar)} | cut -d' ' -f1) = ${shellQuote(params.snapshotUrl.split("#sha256=")[1] ?? "missing")}`,
          `tar -tzf ${shellQuote(tmpTar)} >/dev/null`,
        ]
      : []),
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

/** A destructive cleanup requires an immutable, complete, read-back verified workspace. */
export async function saveVerifiedSandboxWorkspaceToR2(params: {
  sandbox: Sandbox;
  userId: string;
  sessionId: string;
  projectId?: string | null;
  machineId: string;
  purpose?: "cleanup" | "checkpoint";
  previous?: { snapshotUrl: string; bytes: number };
}): Promise<{ snapshotUrl: string; bytes: number }> {
  const config = getR2Config();
  if (!config) throw new Error("R2 is not configured; workspace retained");
  await r2EnsureBucket(config);
  const limits = getR2WorkspaceUploadLimits(
    await resolveUserPlanId(params.userId),
  );
  const base = buildWorkspaceArchiveKey(params).replace(/[^/]+$/, "");
  const id = crypto.randomUUID();
  const key =
    base +
    (params.purpose === "checkpoint" ? "verified/autosave/" : "verified/") +
    encodeURIComponent(params.machineId) +
    "/" +
    id +
    ".tar.gz";
  const put = r2PresignUrl({
    config,
    method: "PUT",
    key,
    expiresSeconds: 900,
    putIfAbsent: true,
  });
  const get = r2PresignUrl({ config, method: "GET", key, expiresSeconds: 900 });
  const tmp = "/tmp/.entry_verified_" + id + ".tar.gz";
  const prior = params.previous;
  let previousSha: string | undefined;
  if (
    params.purpose === "checkpoint" &&
    prior?.snapshotUrl.startsWith(
      R2_SNAPSHOT_PREFIX +
        base +
        "verified/autosave/" +
        encodeURIComponent(params.machineId) +
        "/",
    )
  ) {
    const match = /#sha256=([a-f0-9]{64})$/.exec(prior.snapshotUrl);
    if (match) {
      const head = await r2HeadObject(
        config,
        extractR2KeyFromSnapshotUrl(prior.snapshotUrl),
      );
      if (head.exists && head.bytes === prior.bytes) previousSha = match[1];
    }
  }
  const command = buildVerifiedArchiveCommand(
    params.sandbox.workingDirectory,
    tmp,
    put,
    get,
    Math.min(limits.maxArchiveBytes, 2_147_483_647),
    previousSha,
  );
  const result = await params.sandbox.exec(command, "/tmp", limits.timeoutMs);
  const unchanged = /^unchanged (\d+) ([a-f0-9]{64})$/.exec(
    result.stdout.trim(),
  );
  if (
    result.success &&
    unchanged &&
    prior &&
    previousSha === unchanged[2] &&
    Number(unchanged[1]) === prior.bytes
  )
    return prior;
  const match = /^(\d+) ([a-f0-9]{64})$/.exec(result.stdout.trim());
  if (!result.success && result.stderr?.includes("ENTRY_BACKUP_SIZE_LIMIT")) {
    const error = new Error(
      "Workspace archive exceeds your plan backup size limit; VM retained. Remove only files you no longer need or request a larger archive limit before retrying.",
    );
    error.name = "VerifiedBackupSizeLimit";
    throw error;
  }
  if (!result.success || !match)
    throw new Error(
      "R2 complete workspace backup or read-back checksum failed; workspace retained",
    );
  const bytes = Number(match[1]);
  const head = await r2HeadObject(config, key);
  if (!head.exists || bytes <= 0 || head.bytes !== bytes)
    throw new Error("R2 archive size verification failed; workspace retained");
  // The guest readback and HEAD are not an independent host observation.
  // Destructive cleanup must stream the full stored body, byte count and
  // digest from R2; routine autosaves keep their existing cost bound.
  if (
    params.purpose !== "checkpoint" &&
    !(await r2VerifyObjectDigest(config, key, bytes, match[2]!))
  ) {
    throw new Error(
      "Independent R2 archive readback failed; workspace retained",
    );
  }
  return {
    snapshotUrl: R2_SNAPSHOT_PREFIX + key + "#sha256=" + match[2],
    bytes,
  };
}

export async function verifyPreviousMachineArchive(params: {
  snapshotUrl: string | null;
  bytes: number | null;
  userId: string;
  machineId: string;
}): Promise<boolean> {
  const config = getR2Config();
  if (
    !config ||
    !params.snapshotUrl ||
    !/#sha256=[a-f0-9]{64}$/.test(params.snapshotUrl) ||
    !params.bytes ||
    !isR2SnapshotUrl(params.snapshotUrl)
  )
    return false;
  const key = extractR2KeyFromSnapshotUrl(params.snapshotUrl);
  const user = params.userId.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (
    key.includes("/verified/autosave/") ||
    !key.startsWith("workspaces/" + user + "/") ||
    !key.includes("/verified/" + encodeURIComponent(params.machineId) + "/")
  )
    return false;
  const sha = /#sha256=([a-f0-9]{64})$/.exec(params.snapshotUrl)?.[1];
  if (!sha) return false;
  try {
    const head = await r2HeadObject(config, key);
    if (!head.exists || head.bytes !== params.bytes) return false;
    return await r2VerifyObjectDigest(config, key, params.bytes, sha);
  } catch {
    return false;
  }
}
