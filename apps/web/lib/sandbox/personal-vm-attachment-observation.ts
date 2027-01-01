/**
 * Staged observation only. Neither an observation nor matching verified archive
 * bytes prove that the guest is isolated. No provider or command is dispatched.
 */
import {
  selectPersonalRestoreFromRegistry,
  type PersonalArchivePointer,
  type PersonalRestoreRegistryRow,
} from "./personal-vm-restore-intent.ts";

type Binding = PersonalRestoreRegistryRow["binding"];
type Head = NonNullable<PersonalRestoreRegistryRow["canonicalHead"]>;
export type PhysicalIdentity = Readonly<{
  providerAccount: string;
  machineId: string;
  createReceiptSha: string;
}>;
export type AttachmentRow = Readonly<{
  registry: PersonalRestoreRegistryRow;
  physical: PhysicalIdentity;
}>;
export type AttachmentObservation = Readonly<{
  binding: Binding;
  physical: PhysicalIdentity;
  root: string;
  checkpoint: Readonly<{ head: Head; archive: PersonalArchivePointer }> | null;
}>;
type Read = (binding: Binding) => Promise<readonly AttachmentRow[]>;
const validId = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 128 &&
  /[^A-Za-z0-9_-]/.test(value) === false &&
  value.length > 0;
const validDigest = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length === 64 &&
  /[^a-f0-9]/.test(value) === false;
const validPhysical = (physical: PhysicalIdentity) =>
  physical &&
  validId(physical.providerAccount) &&
  validId(physical.machineId) &&
  validDigest(physical.createReceiptSha);

/** Reads exact binding under staged registry locks. The returned root is an
 * intended path, not a verified mount or security boundary. */
export async function observePersonalAttachment(
  input: {
    requiresSandbox: boolean;
    tier: "free" | "sprint" | "builder" | "scale";
    active: Binding;
    maxArchiveBytes: number;
  },
  read: Read,
): Promise<AttachmentObservation | null> {
  let physical: PhysicalIdentity | undefined;
  let head: Head | null = null;
  const intent = await selectPersonalRestoreFromRegistry(
    input,
    async (binding) => {
      const rows = await read(binding);
      if (rows.length !== 1 || !validPhysical(rows[0]!.physical)) return [];
      const row = rows[0]!;
      physical = Object.freeze({
        providerAccount: row.physical.providerAccount,
        machineId: row.physical.machineId,
        createReceiptSha: row.physical.createReceiptSha,
      });
      const candidate = row.registry.canonicalHead;
      head = candidate
        ? Object.freeze({
            sourceGeneration: candidate.sourceGeneration,
            writeId: candidate.writeId,
            revision: candidate.revision,
          })
        : null;
      return [row.registry];
    },
  );
  if (
    !physical ||
    (intent.kind !== "initialize-empty" && intent.kind !== "restore")
  )
    return null;
  const { binding } = intent;
  // No legacy global /workspace root. Same intentional project shares a root;
  // other scopes, owners, generations and leases never share the proposed path.
  const root = [
    "/entry-personal-vm/v1",
    binding.ownerId,
    binding.leaseGeneration,
    binding.scope.kind,
    binding.scope.id,
    binding.workspaceGeneration,
  ].join("/");
  if (intent.kind === "restore" && !head) return null;
  return Object.freeze({
    binding,
    physical,
    root,
    checkpoint:
      intent.kind === "restore" && head
        ? Object.freeze({ head, archive: intent.archive })
        : null,
  });
}

/** Compare a fresh staging read to the earlier observation. This is a stale
 * metadata check only: even an exact match confers no guest command grant. */
export function samePersonalAttachmentObservation(
  expected: AttachmentObservation,
  current: AttachmentObservation | null,
): boolean {
  return (
    current !== null &&
    expected.binding.ownerId === current.binding.ownerId &&
    expected.binding.chatId === current.binding.chatId &&
    expected.binding.scope.kind === current.binding.scope.kind &&
    expected.binding.scope.id === current.binding.scope.id &&
    expected.binding.leaseGeneration === current.binding.leaseGeneration &&
    expected.binding.workspaceGeneration ===
      current.binding.workspaceGeneration &&
    expected.physical.providerAccount === current.physical.providerAccount &&
    expected.physical.machineId === current.physical.machineId &&
    expected.physical.createReceiptSha === current.physical.createReceiptSha &&
    expected.root === current.root &&
    (expected.checkpoint === null
      ? current.checkpoint === null
      : current.checkpoint !== null &&
        expected.checkpoint.head.revision ===
          current.checkpoint.head.revision &&
        expected.checkpoint.head.sourceGeneration ===
          current.checkpoint.head.sourceGeneration &&
        expected.checkpoint.head.writeId === current.checkpoint.head.writeId &&
        expected.checkpoint.archive.ownerId ===
          current.checkpoint.archive.ownerId &&
        expected.checkpoint.archive.scope.kind ===
          current.checkpoint.archive.scope.kind &&
        expected.checkpoint.archive.scope.id ===
          current.checkpoint.archive.scope.id &&
        expected.checkpoint.archive.sourceGeneration ===
          current.checkpoint.archive.sourceGeneration &&
        expected.checkpoint.archive.writeId ===
          current.checkpoint.archive.writeId &&
        expected.checkpoint.archive.key === current.checkpoint.archive.key &&
        expected.checkpoint.archive.bytes ===
          current.checkpoint.archive.bytes &&
        expected.checkpoint.archive.sha256 ===
          current.checkpoint.archive.sha256)
  );
}

/** Boxd's raw SDK uses a shared machine user. CWD does not enforce isolation.
 * Keep the operation gate closed until trusted guest isolation exists. */
export function personalAttachmentCapability(): Readonly<{
  isolatedGuestCommands: false;
  allowAttach: false;
}> {
  return Object.freeze({ isolatedGuestCommands: false, allowAttach: false });
}
