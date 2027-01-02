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

/** A recorded archive must exist before admission can allocate a replacement
 * VM. HEAD is an availability check only; restore still verifies the bytes. */
export async function checkRecordedR2Archive(params: {
  snapshotUrl: string;
  expectedUserId: string;
  expectedBytes?: number | null;
}): Promise<{ available: boolean }> {
  const config = getR2Config();
  if (!config || !isR2SnapshotUrl(params.snapshotUrl))
    return { available: false };
  const key = extractR2KeyFromSnapshotUrl(params.snapshotUrl);
  const safeExpectedUser = params.expectedUserId.replace(
    /[^a-zA-Z0-9_-]/g,
    "_",
  );
  if (!key.startsWith(`workspaces/${safeExpectedUser}/`))
    return { available: false };
  const verified = params.snapshotUrl.includes("/verified/");
  if (verified && !/#sha256=[a-f0-9]{64}$/.test(params.snapshotUrl))
    return { available: false };
  const head = await r2HeadObject(config, key);
  return {
    available:
      head.exists &&
      Number.isSafeInteger(head.bytes) &&
      head.bytes > 0 &&
      (!verified ||
        (Number.isSafeInteger(params.expectedBytes) &&
          head.bytes === params.expectedBytes)),
  };
}

/** Bound both discovery and restore HEADs so an unavailable object store
 * cannot indefinitely delay admission or hold an allocated candidate. */
async function boundedArchiveHead(
  config: NonNullable<ReturnType<typeof getR2Config>>,
  key: string,
  timeoutMs: number,
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => {
          reject(new Error("Workspace archive lookup timed out"));
          controller.abort();
        },
        Math.min(10_000, Math.max(1, timeoutMs)),
      );
    });
    return await Promise.race([
      r2HeadObject(config, key, { signal: controller.signal }),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Read only the deterministic archive for this workspace, before admitting a
 * new VM. A timeout or invalid object is not proof of absence. */
export async function checkDiscoveredR2Archive(
  params: Parameters<typeof buildWorkspaceArchiveKey>[0],
  timeoutMs = 10_000,
): Promise<
  | { configured: false }
  | { configured: true; snapshotUrl: string; available: boolean }
> {
  const config = getR2Config();
  if (!config) return { configured: false };
  const key = buildWorkspaceArchiveKey(params);
  const head = await boundedArchiveHead(config, key, timeoutMs);
  if (head.exists && (!Number.isSafeInteger(head.bytes) || head.bytes <= 0))
    throw new Error("Workspace archive size could not be verified");
  return {
    configured: true,
    snapshotUrl: `r2:${key}`,
    available: head.exists,
  };
}

/**
 * Streams a workspace tarball directly from Cloudflare R2 into the Boxd VM
 * using a 10-minute presigned GET URL and extracts it into `workingDirectory`.
 * Handles multi-GB Scale workspaces with zero `ARG_MAX` or serverless memory limits.
 */
export async function restoreSandboxWorkspaceFromR2(
  params: {
    sandbox: Sandbox;
    snapshotUrl: string;
    expectedUserId: string;
  },
  headTimeoutMs = 10_000,
): Promise<{ restored: boolean; bytes: number }> {
  const config = getR2Config();
  if (!isR2SnapshotUrl(params.snapshotUrl)) {
    return { restored: false, bytes: 0 };
  }
  if (!config) throw new Error("Workspace backup configuration unavailable");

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

  const head = await boundedArchiveHead(config, key, headTimeoutMs);
  if (!head.exists) return { restored: false, bytes: 0 };
  if (!Number.isSafeInteger(head.bytes) || head.bytes <= 0) {
    // A present zero-length or malformed archive is not evidence that this
    // workspace has no saved data. Do not let the optional caller publish a
    // fresh workspace in place of an unverifiable backup.
    throw new Error("Workspace archive size could not be verified");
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
    // A provider response or legacy archive can be incomplete even when the
    // download command succeeds. Validate its length and integrity before
    // tar can overwrite any useful workspace files.
    `test "$(wc -c < ${shellQuote(tmpTar)})" -eq ${head.bytes}`,
    ...(params.snapshotUrl.includes("/verified/")
      ? [
          `test $(sha256sum ${shellQuote(tmpTar)} | cut -d' ' -f1) = ${shellQuote(params.snapshotUrl.split("#sha256=")[1] ?? "missing")}`,
        ]
      : [`gzip -t ${shellQuote(tmpTar)}`]),
    `tar -tzf ${shellQuote(tmpTar)} >/dev/null`,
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

/** A dispatched single PUT has no terminal fence. A negative read is not
 * proof of failure, and guest diagnostics are not authenticated provider proof.
 * This receipt is diagnostic only: it cannot authorize recovery or deletion. */
interface VerifiedUploadAttempt {
  key: string;
  writeId: string;
  machineId: string;
  sessionId: string;
  bytes?: number;
  sha256?: string;
}

// Keep internal correlation out of enumerable Error fields, JSON responses,
// ordinary logs and generic workflow serialization. Only an explicit in-process
// consumer may inspect this non-authorizing receipt.
const unknownUploadAttempts = new WeakMap<
  Error,
  Readonly<VerifiedUploadAttempt>
>();

export class VerifiedBackupOutcomeUnknownError extends Error {
  constructor(message: string, attempt: VerifiedUploadAttempt) {
    super(message);
    this.name = "VerifiedBackupOutcomeUnknownError";
    unknownUploadAttempts.set(this, Object.freeze({ ...attempt }));
  }

  get attempt(): Readonly<VerifiedUploadAttempt> {
    return unknownUploadAttempts.get(this)!;
  }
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
  try {
    await r2EnsureBucket(config);
  } catch {
    throw new Error(
      "R2 workspace backup preparation unavailable; workspace retained",
    );
  }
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
    writeId: id,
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
      try {
        const head = await r2HeadObject(
          config,
          extractR2KeyFromSnapshotUrl(prior.snapshotUrl),
        );
        if (head.exists && head.bytes === prior.bytes) previousSha = match[1];
      } catch {
        // Optional optimization must not expose the prior private archive key.
        // Without a verified prior receipt, create a new immutable checkpoint.
      }
    }
  }
  const command = buildVerifiedArchiveCommand(
    params.sandbox.workingDirectory,
    tmp,
    put,
    get,
    Math.min(limits.maxArchiveBytes, 2_147_483_647),
    previousSha,
    id,
  );
  const attempt = {
    key,
    writeId: id,
    machineId: params.machineId,
    sessionId: params.sessionId,
  };
  let result;
  try {
    result = await params.sandbox.exec(command, "/tmp", limits.timeoutMs);
  } catch {
    throw new VerifiedBackupOutcomeUnknownError(
      "R2 workspace backup outcome unconfirmed; machine retained",
      attempt,
    );
  }
  const stdout = typeof result?.stdout === "string" ? result.stdout.trim() : "";
  const stderr = typeof result?.stderr === "string" ? result.stderr : "";
  const unchanged = /^unchanged (\d+) ([a-f0-9]{64})$/.exec(stdout);
  if (
    result?.success &&
    unchanged &&
    prior &&
    previousSha === unchanged[2] &&
    Number(unchanged[1]) === prior.bytes
  )
    return prior;
  const match = /^(\d+) ([a-f0-9]{64})$/.exec(stdout);
  if (!result?.success && stderr.trim() === "ENTRY_BACKUP_SIZE_LIMIT") {
    const error = new Error(
      "Workspace archive exceeds your plan backup size limit; VM retained. Remove only files you no longer need or request a larger archive limit before retrying.",
    );
    error.name = "VerifiedBackupSizeLimit";
    throw error;
  }
  if (!result?.success || !match) {
    const prepared =
      /(?:^|\n)ENTRY_BACKUP_PREPARED (\d+) ([a-f0-9]{64})(?:\n|$)/.exec(stderr);
    const size = Number(prepared?.[1]);
    throw new VerifiedBackupOutcomeUnknownError(
      "R2 complete workspace backup or read-back checksum failed; workspace retained",
      prepared &&
        Number.isSafeInteger(size) &&
        size > 0 &&
        size <= 2_147_483_647
        ? { ...attempt, bytes: size, sha256: prepared[2]! }
        : attempt,
    );
  }
  const bytes = Number(match[1]);
  const attemptedArchive = { ...attempt, bytes, sha256: match[2]! };
  // Even a signed HEAD 404 after a timeout is not a terminal failed PUT.
  // Never turn an absent or mismatched read into a destructive failure receipt.
  let head;
  try {
    head = await r2HeadObject(config, key);
  } catch {
    throw new VerifiedBackupOutcomeUnknownError(
      "R2 archive size verification failed; workspace retained",
      attemptedArchive,
    );
  }
  if (
    !head.exists ||
    !Number.isSafeInteger(bytes) ||
    bytes <= 0 ||
    head.bytes !== bytes ||
    head.writeId !== id
  )
    throw new VerifiedBackupOutcomeUnknownError(
      "R2 archive size or write identity verification failed; workspace retained",
      attemptedArchive,
    );
  // The guest readback and HEAD are not an independent host observation.
  // Destructive cleanup must stream the full stored body, byte count and
  // digest from R2; routine autosaves keep their existing cost bound.
  if (
    params.purpose !== "checkpoint" &&
    !(await r2VerifyObjectDigest(config, key, bytes, match[2]!, id))
  ) {
    throw new VerifiedBackupOutcomeUnknownError(
      "Independent R2 archive readback failed; workspace retained",
      attemptedArchive,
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
