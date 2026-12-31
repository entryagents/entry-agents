/** Dormant byte-integrity adapter for the personal VM registry. The expected
 * identity must come from an authorized immutable checkpoint head, never
 * request data or object listing. It does not read/write the registry, select
 * a workspace, attest tar safety, authorize extraction, or activate a VM.
 */
import {
  personalArchiveKey,
  type PersonalArchivePointer,
} from "./personal-vm-restore-intent.ts";
import {
  r2VerifyObjectDigestBoundedTransport,
  type R2Config,
} from "./r2-workspace.ts";

const MAX_R2_VERIFY_BYTES = 2_147_483_647;

export async function verifyPersonalCheckpointObject(
  config: R2Config,
  expected: PersonalArchivePointer,
  offered: PersonalArchivePointer,
  maxArchiveBytes: number,
): Promise<Readonly<PersonalArchivePointer> | null> {
  let pointer: Readonly<PersonalArchivePointer>;
  try {
    const key = personalArchiveKey(expected);
    if (
      !key ||
      personalArchiveKey(offered) !== key ||
      expected.key !== key ||
      offered.key !== key ||
      offered.ownerId !== expected.ownerId ||
      offered.scope.kind !== expected.scope.kind ||
      offered.scope.id !== expected.scope.id ||
      offered.sourceGeneration !== expected.sourceGeneration ||
      offered.writeId !== expected.writeId ||
      offered.bytes !== expected.bytes ||
      offered.sha256 !== expected.sha256 ||
      !Number.isSafeInteger(maxArchiveBytes) ||
      maxArchiveBytes <= 0 ||
      maxArchiveBytes > MAX_R2_VERIFY_BYTES ||
      !Number.isSafeInteger(offered.bytes) ||
      offered.bytes <= 0 ||
      offered.bytes > maxArchiveBytes ||
      typeof offered.sha256 !== "string" ||
      offered.sha256.length !== 64 ||
      /[^a-f0-9]/.test(offered.sha256)
    )
      return null;
    // Snapshot exact bytes metadata before asynchronous provider I/O. Do not
    // return caller-owned objects or inspect different checkpoint candidates.
    pointer = Object.freeze({
      ownerId: offered.ownerId,
      scope: Object.freeze({ kind: offered.scope.kind, id: offered.scope.id }),
      sourceGeneration: offered.sourceGeneration,
      writeId: offered.writeId,
      key,
      bytes: offered.bytes,
      sha256: offered.sha256,
    });
  } catch {
    return null;
  }
  // Use the dedicated native Node streaming SigV4 verifier: status 200, required write-id
  // metadata, explicit byte limit, exact SHA-256, no redirects. HEAD or ETag
  // alone is insufficient. This receipt must not be confused with a trusted
  // archive format/ownership attestation or a durable publication witness.
  return (await r2VerifyObjectDigestBoundedTransport(
    config,
    pointer.key,
    pointer.bytes,
    pointer.sha256,
    pointer.writeId,
  ))
    ? pointer
    : null;
}
