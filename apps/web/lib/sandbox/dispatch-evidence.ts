import { createHash } from "node:crypto";
import type {
  BoxdAllocationScope,
  BoxdCreatedCandidate,
} from "@entry-agents/sandbox";

export type SandboxDispatchEvidence = {
  version: 1;
  phase: "reserved" | "dispatching" | "candidate-returned";
  workspaceDigest: string;
  originRunId: string | null;
  expectedLifecycleVersion: number;
  expectedRuntimeHandle: string | null;
  archive: {
    pointerDigest: string;
    sha256: string | null;
    bytes: number | null;
    exactWorkspaceScope: boolean;
    sourceMachineDigest: string | null;
  } | null;
  provider: BoxdAllocationScope | null;
  dispatchedAt: string | null;
  candidate: BoxdCreatedCandidate | null;
};

export function dispatchDigest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

/** Preserve provenance without storing a presigned URL or guessing a legacy
 * archive is complete. Exact checksum/size must still be revalidated. */
export function dispatchArchiveEvidence(input: {
  userId: string;
  sessionId: string;
  projectId?: string | null;
  snapshotUrl?: string | null;
  snapshotSizeBytes?: number | null;
}): SandboxDispatchEvidence["archive"] {
  const { snapshotUrl } = input;
  if (!snapshotUrl) return null;
  const safe = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "_");
  const prefix = `r2:workspaces/${safe(input.userId)}/${input.projectId ? "projects/" + safe(input.projectId) : "sessions/" + safe(input.sessionId)}/verified/`;
  const match =
    /^(?:autosave\/)?([^/]+)\/[^/]+\.tar\.gz#sha256=([a-f0-9]{64})$/.exec(
      snapshotUrl.startsWith(prefix) ? snapshotUrl.slice(prefix.length) : "",
    );
  return {
    pointerDigest: dispatchDigest(snapshotUrl),
    sha256: match?.[2] ?? null,
    bytes:
      typeof input.snapshotSizeBytes === "number" &&
      Number.isSafeInteger(input.snapshotSizeBytes) &&
      input.snapshotSizeBytes > 0
        ? input.snapshotSizeBytes
        : null,
    exactWorkspaceScope: Boolean(match),
    sourceMachineDigest: match ? dispatchDigest(match[1]!) : null,
  };
}
