/** Dormant transaction reader for the staged schema fixture only. No runtime
 * caller or database connection factory is supplied. Caller retains the
 * transaction and its locks; this read alone grants no provider authority. */
import type { TransactionSql } from "postgres";
import type { PersonalRestoreRegistryRow } from "@/lib/sandbox/personal-vm-restore-intent";

type Binding = PersonalRestoreRegistryRow["binding"];
type BindingRow = {
  state: "new" | "saved";
};
type HeadRow = {
  source_generation: string;
  write_id: string;
  revision: string;
  object_key: string;
  bytes: string;
  digest: string;
  verified_object_key: string;
  verified_bytes: string;
  verified_digest: string;
};

export async function readStagedPersonalRestoreBinding(
  tx: TransactionSql,
  binding: Binding,
): Promise<readonly PersonalRestoreRegistryRow[]> {
  const { ownerId, chatId, scope, leaseGeneration, workspaceGeneration } =
    binding;
  // Explicit lease -> workspace -> chat binding lock order. A join with
  // FOR SHARE OF all three would leave row-lock order to the query plan.
  // Every predicate is exact owner scoped; retirement and canonical head
  // mutation conflict with these locks, including first head insertion.
  const leases = await tx<{ id: string }[]>`
    SELECT lease_generation AS id FROM entry_personal_vm_draft.leases
    WHERE owner_id=${ownerId} AND lease_generation=${leaseGeneration}
      AND state='active' FOR SHARE`;
  if (leases.length !== 1) return [];
  const rows = await tx<BindingRow[]>`
    SELECT state FROM entry_personal_vm_draft.workspaces
    WHERE owner_id=${ownerId} AND scope_kind=${scope.kind} AND scope_id=${scope.id}
      AND workspace_generation=${workspaceGeneration} AND lease_generation=${leaseGeneration}
      AND state IN ('new','saved') FOR SHARE`;
  if (rows.length !== 1) return [];
  const [workspace] = rows;
  if (!workspace) return [];
  const bindings = await tx<{ id: string }[]>`
    SELECT chat_id AS id FROM entry_personal_vm_draft.chat_bindings
    WHERE owner_id=${ownerId} AND chat_id=${chatId} AND active
      AND scope_kind=${scope.kind} AND scope_id=${scope.id}
      AND lease_generation=${leaseGeneration} AND workspace_generation=${workspaceGeneration}
    FOR SHARE`;
  if (bindings.length !== 1) return [];
  // No row lock on the head: a concurrent UPDATE first locks its tuple and
  // then waits at the workspace-lock trigger. Our workspace SHARE excludes
  // commits of such writes; MVCC reads the committed head without deadlocking.
  // Archives and independent verification receipts are immutable. This DAO
  // only supports new/saved state; attached roots need a separate guest receipt.
  const heads = await tx<HeadRow[]>`
    SELECT h.source_generation, h.write_id, h.revision::text,
      a.object_key, a.bytes::text, a.digest,
      v.object_key AS verified_object_key, v.bytes::text AS verified_bytes,
      v.digest AS verified_digest
    FROM entry_personal_vm_draft.workspace_heads h
    JOIN entry_personal_vm_draft.archives a
      ON a.owner_id=h.owner_id AND a.scope_kind=h.scope_kind AND a.scope_id=h.scope_id
      AND a.source_generation=h.source_generation AND a.write_id=h.write_id
    JOIN entry_personal_vm_draft.archive_verifications v
      ON v.owner_id=a.owner_id AND v.scope_kind=a.scope_kind AND v.scope_id=a.scope_id
      AND v.source_generation=a.source_generation AND v.write_id=a.write_id
    WHERE h.owner_id=${ownerId} AND h.scope_kind=${scope.kind} AND h.scope_id=${scope.id}
      AND h.lease_generation=${leaseGeneration} AND h.workspace_generation=${workspaceGeneration}
    LIMIT 2`;
  if (heads.length > 1) return [];
  const [head] = heads;
  const common = head
    ? {
        ownerId,
        scope,
        sourceGeneration: head.source_generation,
        writeId: head.write_id,
      }
    : null;
  return [
    {
      binding,
      workspaceState: workspace.state,
      attachedEvidence: null,
      canonicalHead: common
        ? {
            sourceGeneration: common.sourceGeneration,
            writeId: common.writeId,
            revision: Number(head?.revision),
          }
        : null,
      saved:
        common && head
          ? {
              ...common,
              key: head.object_key,
              bytes: Number(head.bytes),
              sha256: head.digest,
            }
          : null,
      verifiedArchive:
        common && head
          ? {
              ...common,
              key: head.verified_object_key,
              bytes: Number(head.verified_bytes),
              sha256: head.verified_digest,
            }
          : null,
    },
  ];
}

/** Exact physical identity observation within the same staged transaction.
 * The preceding binding read holds lease/workspace/chat locks until the caller
 * closes the transaction. This second projection never lists provider machines. */
export async function readStagedPersonalAttachment(
  tx: TransactionSql,
  binding: Binding,
): Promise<
  readonly {
    registry: PersonalRestoreRegistryRow;
    physical: {
      providerAccount: string;
      machineId: string;
      createReceiptSha: string;
    };
  }[]
> {
  const rows = await readStagedPersonalRestoreBinding(tx, binding);
  if (rows.length !== 1 || !rows[0]) return [];
  const leases = await tx<
    {
      provider_account: string;
      machine_id: string;
      create_receipt_sha: string;
    }[]
  >`
    SELECT provider_account,machine_id,create_receipt_sha
    FROM entry_personal_vm_draft.leases
    WHERE owner_id=${binding.ownerId}
      AND lease_generation=${binding.leaseGeneration}
      AND state='active' FOR SHARE`;
  const [lease] = leases;
  if (leases.length !== 1 || !lease) return [];
  return [
    {
      registry: rows[0],
      physical: {
        providerAccount: lease.provider_account,
        machineId: lease.machine_id,
        createReceiptSha: lease.create_receipt_sha,
      },
    },
  ];
}
