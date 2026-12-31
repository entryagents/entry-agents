# Dormant checkpoint publication proof

This is a dependency of the staged personal-VM registry fixture, not a live
backup/restore implementation. It has no runtime caller, provider access,
object store access, schema migration or deletion authority.

The fixture checkpoints one exact owner/scope/workspace generation bound to an
active chat on an active lease. It takes the lease SHARE, workspace UPDATE,
then binding SHARE locks in the registry order. All cooperating future writers
must use that order; arbitrary raw head writers are not authorized by this
proof. It uses an expected old head and strictly monotonic revision captured by
the future trusted controller before the backup. This witness is not a durable
backup claim. The verified checkpoint must have the current workspace generation,
canonical scoped object key, and exact independently verified byte size and
digest. An absent receipt, stale expected head, retired binding or generation,
or scope mismatch does not advance the head.

The canonical head replacement and workspace saved state change are performed
in one transaction. A failed or interrupted transaction preserves the previous
head. Two concurrent cooperating writers starting from the same expected head
cannot both advance it. Each first publication starts at revision 1 and each
replacement advances exactly once. The immutable publication ledger prevents
an earlier verified receipt from becoming canonical again in the same target
generation (A→B→A), and no-op replay cannot advance it. Even a caller with the
current receipt and a stale or future revision is blocked. A new generation
cannot select the old generation's checkpoint as a new write. Previous verified archives and historical heads
remain available; the writer does not delete them.

The PostgreSQL fixture creates a fresh test database on an explicitly supplied
localhost port. It uses compressed synthetic local bytes and a separate
verification connection that reads those bytes, computes SHA-256 and byte
length, and inserts the exact receipt. This verifies the staged identity and
transaction protocol, **not** archive extraction, R2 durability, remote-object
attestation, provider deletion, runtime isolation, project membership or
production backup recovery.

Before enabling a real writer: implement durable, authenticated operation
claims capturing the prior head before snapshot work, independently attest the
actual immutable R2 object and content digest, enforce project authorization,
fence lifecycle/old-worker admission and require every canonical mutation to
use the same lock and CAS protocol. Verify actual storage and deletion recovery
separately. Never rely on the local fixture as permission to delete a VM.

Run only against disposable local PostgreSQL:

```sh
PERSONAL_VM_REGISTRY_TEST_PORT=<local-fixture-port> bun test \
  apps/web/lib/db/staged/personal-vm-checkpoint-writer.postgres.test.ts
```
