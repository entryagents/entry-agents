# Verified Boxd workspace cleanup: rollout safety gate

Do not enable destructive cleanup in shared/production environments yet. The default is fail-closed. The operator-only variable `ENTRY_ENABLE_VERIFIED_BOXD_DELETE=isolated-canary` plus the exact `ENTRY_VERIFIED_BOXD_DELETE_CANARY_MACHINE_ID` is for that single isolated test VM with no other writers. No interactive terminal, dev-server, git or SSH session may use it. Existing active chat/provisioning/command records are checked and their shared physical machine rows are claimed before backup and rechecked before deletion. Direct terminal, Git branch creation, connect-repo, and dev-server requests now acquire a shared-machine row-locked operation marker before connecting. This is not yet comprehensive: agent/tool admission, other direct Git/files routes, SSH and background process quiescence still need coverage, and a process can write after the archive is built.

## Backup and deletion behavior

- Full workspace tarball, including hidden files and build directories, with no file exclusions. The compressed archive must fit the plan limit. If it doesn't fit or the tar/readback/HEAD checks fail, retain the physical VM and its handle. User can remove files they no longer need, or support can increase the backup limit. Never delete the VM to enforce the limit.
- A new R2 object is written, checked by streamed SHA-256 readback and HEAD byte count, then persisted with hash and size before delete. Only confirmed provider absence permits clearing the machine ID; retries without a current verified archive retain the handle.
- Provider auto-destroy is disabled when creating new VMs; normal auto-suspend and auto-hibernate settings stay enabled. Existing provider timers must be inspected and disabled separately (installed SDK exposes no setter for auto-destroy). No bulk cleanup of existing machines or name-only legacy state. An already absent machine without a verified archive cannot be safely rebuilt; retain the record for explicit recovery.
- Verified R2 archives are excluded from automated snapshot expiry and cap deletion until a replacement retention policy with safe last-copy guarantees is implemented. This incurs R2 storage cost; orphaned and superseded objects need a separate safe garbage-collection design.
- A verified backup restore downloads, checksum-validates, validates tar contents and extracts before making a new workspace available. Preserve archive pointer on failure, never treat an R2 failure as successful empty restore.

## Launch gate

Before enabling in a shared environment, extend the machine-scoped atomic admission to remaining mutable commands, Git/files routes, provisioning/reconnect and provider-side SSH; quiesce background writers for the archive/delete window. Exercise race tests and verify end-to-end upload, delete, restore and provider billing with an isolated test VM. Until then do not promise loss-free deletion; default-disabled behavior is deliberate.

## Legacy snapshot retention hold

The cron/admin legacy 14-day snapshot reaper and the unused legacy overflow-cap
eviction entry point are fail-closed too. Their previous code counted failed
provider deletion or missing R2 configuration as success, cleared session
references, and treated Boxd inventory age as proof of orphanhood, including
snapshots referenced by live/newer sessions. A fixed cutoff also cannot express
all existing plan-specific retention windows. Even checking references before
delete is insufficient: provisioning/restore/pointer writers do not participate
in a shared snapshot deletion claim, and legacy names do not establish backup
identity or ownership. The installed Boxd SDK 0.2.14 documents snapshots as
latest-only versions under a name, supports re-saving that name, and exposes
`delete(name, { org? })` without an expected generation parameter
(`dist/snapshots.js`, `dist/snapshots.d.ts`); Entry’s wrapper passes the name
alone. Even a recent list response is not a version-fenced delete.

These entry points now report zero actual legacy deletions/evictions and
`legacyCleanupDisabled: true`. The legacy cleanup path performs no provider
inventory, delete or session pointer access. Existing plan cap/retention metadata and restoration eligibility
are unchanged, and the separate default-disabled isolated-canary superseded
autosave GC invocation is preserved. Retaining legacy objects costs storage
until a verified retention/recovery protocol can safely reconcile ownership,
references, in-flight restores, confirmed backup identity and provider outcomes.
Do not re-enable age-only or cap-only deletion to reclaim this storage.

Operator requests that identify a specific machine must bind the cleanup adapter
to that same ID: a later session reread must not retarget deletion onto a
replacement machine. The adapter also refuses an observed cross-owner reference
to the same Boxd machine ID inside its owner-scoped claim and each persistence/
finalization recheck transaction. The DB lookup returns only a bounded boolean,
not other tenants' row data. This is defensive detection, **not** a global
ownership lock: current JSONB sandbox references have no global unique ownership
constraint, and an uninstrumented writer can publish a foreign reference after
the transaction's check, or after backup persistence before the provider call.
The global Boxd credential does not prove tenant ownership. Keep production
deletion disabled and require a shared global machine admission/ownership
protocol before broad rollout.

## Autosave timing and remaining writer coverage

Current checkpoints are not synchronous per-write backups. The direct file
editor, Git branch creation/repository connection, terminal and browser
operations use a workspace operation lease; releasing that lease normally
queues a durable checkpoint with a 15-second delay. Busy checkpoints get four
attempts spaced 30 seconds apart (the final busy result is not itself a durable
dirty-generation record). Dev-server leases explicitly skip queueing. Agent
turns attempt a mid-turn checkpoint at completed write/edit/bash boundaries,
at most once per 60 seconds, and a best-effort checkpoint at turn completion.
These are scheduling thresholds, not R2 availability or write-flush guarantees.
A long tool, workflow cancellation/failure, queue dispatch failure, or a
detached writer can therefore leave newer changes only in the retained VM.

Git discard now shares the direct writer lease: it updates activity and queues
a checkpoint even if a partially executed multi-command discard fails. It
cannot mutate a workspace already claimed by an autosave or active chat when
it attempts admission. Prior to this fix, discard directly restored/reset/
cleaned the Git working tree and index without that lease or checkpoint
request; a previously saved archive could retain content the user had discarded.

Verified autosaves use unique R2 keys scoped to workspace and machine, and
publication compares the machine group, prior pointer, activity timestamp and
lease marker. There is no universally incremented dirty revision. Detached
code-editor/dev-server processes and provider-side SSH need a writer-quiescence
contract; agent tool admission and mid-turn checkpoint timing also need a
shared machine-level fence. A later pointer is not evidence of every write
being durable. Keep verified VM deletion disabled pending that contract;
do not treat a best-effort autosave as permission to delete a VM.
