/** Dormant checkpoint publication seam for the staged registry fixture.
 * No connection, archive upload, verification authority or live caller.
 * A cooperating writer holds this transaction through commit; a result
 * alone is not an operation grant and must not authorize provider deletion. */
import type { TransactionSql } from "postgres";
import {
  personalArchiveKey,
  type PersonalArchivePointer,
  type PersonalRestoreRegistryRow,
} from "@/lib/sandbox/personal-vm-restore-intent";

type Binding = PersonalRestoreRegistryRow["binding"];
type Head = PersonalRestoreRegistryRow["canonicalHead"];

export async function publishStagedPersonalCheckpoint(
  tx: TransactionSql,
  input: {
    binding: Binding;
    expectedHead: Head;
    candidate: PersonalArchivePointer;
  },
): Promise<"published" | "blocked"> {
  const { binding, expectedHead, candidate } = input;
  const { ownerId, chatId, scope, leaseGeneration, workspaceGeneration } =
    binding;
  const canonical = personalArchiveKey(candidate);
  if (
    expectedHead !== null &&
    (!Number.isSafeInteger(expectedHead.revision) ||
      expectedHead.revision < 1 ||
      expectedHead.revision >= Number.MAX_SAFE_INTEGER)
  )
    return "blocked";
  if (
    !canonical ||
    candidate.ownerId !== ownerId ||
    candidate.scope.kind !== scope.kind ||
    candidate.scope.id !== scope.id ||
    candidate.sourceGeneration !== workspaceGeneration ||
    candidate.key !== canonical ||
    !Number.isSafeInteger(candidate.bytes) ||
    candidate.bytes <= 0 ||
    typeof candidate.sha256 !== "string" ||
    candidate.sha256.length !== 64 ||
    /[^a-f0-9]/.test(candidate.sha256) ||
    (scope.kind === "chat" && scope.id !== chatId)
  )
    return "blocked";

  // All cooperating writers take lease -> workspace -> binding, with
  // UPDATE (not a SHARE-to-UPDATE upgrade) on the workspace.
  const leases = await tx<{ id: string }[]>`
    SELECT lease_generation AS id FROM entry_personal_vm_draft.leases
    WHERE owner_id=${ownerId} AND lease_generation=${leaseGeneration}
      AND state='active' FOR SHARE`;
  if (leases.length !== 1) return "blocked";
  const workspaces = await tx<{ state: "new" | "saved" }[]>`
    SELECT state FROM entry_personal_vm_draft.workspaces
    WHERE owner_id=${ownerId} AND scope_kind=${scope.kind} AND scope_id=${scope.id}
      AND lease_generation=${leaseGeneration} AND workspace_generation=${workspaceGeneration}
      AND state IN ('new','saved') FOR UPDATE`;
  if (workspaces.length !== 1) return "blocked";
  const bindings = await tx<{ id: string }[]>`
    SELECT chat_id AS id FROM entry_personal_vm_draft.chat_bindings
    WHERE owner_id=${ownerId} AND chat_id=${chatId} AND active
      AND scope_kind=${scope.kind} AND scope_id=${scope.id}
      AND lease_generation=${leaseGeneration} AND workspace_generation=${workspaceGeneration}
    FOR SHARE`;
  if (bindings.length !== 1) return "blocked";

  const heads = await tx<
    { source_generation: string; write_id: string; revision: string }[]
  >`
    SELECT source_generation,write_id,revision::text FROM entry_personal_vm_draft.workspace_heads
    WHERE owner_id=${ownerId} AND scope_kind=${scope.kind} AND scope_id=${scope.id}
      AND workspace_generation=${workspaceGeneration} AND lease_generation=${leaseGeneration}`;
  const current = heads[0];
  if (
    heads.length > 1 ||
    (workspaces[0]?.state === "saved") !== Boolean(current) ||
    (expectedHead === null
      ? current !== undefined
      : !current ||
        current.source_generation !== expectedHead.sourceGeneration ||
        current.write_id !== expectedHead.writeId ||
        Number(current.revision) !== expectedHead.revision)
  )
    return "blocked";

  // Reuse only an independent immutable receipt of precisely the staged
  // bytes. The schema's composite FK authenticates lineage, not R2 bytes;
  // only the future verifier can attest actual remote-object provenance.
  const receipts = await tx<{ id: string }[]>`
    SELECT write_id AS id FROM entry_personal_vm_draft.archive_verifications
    WHERE owner_id=${ownerId} AND scope_kind=${scope.kind} AND scope_id=${scope.id}
      AND source_generation=${workspaceGeneration} AND write_id=${candidate.writeId}
      AND object_key=${candidate.key} AND bytes=${candidate.bytes} AND digest=${candidate.sha256}`;
  if (receipts.length !== 1) return "blocked";
  // A checkpoint that has ever been canonical for this target generation is
  // not a new write. This closes A->B->A and no-op replay even if a caller
  // obtains the current revision (the ledger trigger enforces it for SQL).
  const published = await tx<{ id: string }[]>`
    SELECT write_id AS id FROM entry_personal_vm_draft.checkpoint_publications
    WHERE owner_id=${ownerId} AND scope_kind=${scope.kind} AND scope_id=${scope.id}
      AND workspace_generation=${workspaceGeneration} AND lease_generation=${leaseGeneration}
      AND source_generation=${workspaceGeneration} AND write_id=${candidate.writeId}`;
  if (published.length !== 0) return "blocked";

  if (!current) {
    const written = await tx<{ id: string }[]>`
      INSERT INTO entry_personal_vm_draft.workspace_heads
      VALUES (${ownerId},${scope.kind},${scope.id},${workspaceGeneration},${leaseGeneration},${workspaceGeneration},${candidate.writeId})
      ON CONFLICT DO NOTHING RETURNING write_id AS id`;
    if (written.length !== 1) throw new Error("Checkpoint insert CAS lost");
  } else {
    const written = await tx<{ id: string }[]>`
      UPDATE entry_personal_vm_draft.workspace_heads
      SET source_generation=${workspaceGeneration},write_id=${candidate.writeId},revision=revision+1
      WHERE owner_id=${ownerId} AND scope_kind=${scope.kind} AND scope_id=${scope.id}
        AND workspace_generation=${workspaceGeneration} AND lease_generation=${leaseGeneration}
        AND source_generation=${current.source_generation} AND write_id=${current.write_id} AND revision=${current.revision}
      RETURNING write_id AS id`;
    if (written.length !== 1)
      throw new Error("Checkpoint replacement CAS lost");
  }
  const changed = await tx<{ id: string }[]>`
    UPDATE entry_personal_vm_draft.workspaces SET state='saved'
    WHERE owner_id=${ownerId} AND scope_kind=${scope.kind} AND scope_id=${scope.id}
      AND workspace_generation=${workspaceGeneration} AND lease_generation=${leaseGeneration}
      AND state IN ('new','saved') RETURNING workspace_generation AS id`;
  if (changed.length !== 1) throw new Error("Checkpoint workspace CAS lost");
  return "published";
}
