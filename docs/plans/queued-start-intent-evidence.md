# Queue-start intent: remaining authority boundary

This is an evidence checkpoint, not a release controller or dispatcher.
Entry's direct-ingress foundation has an owner/session/chat scope, database
ownership epoch, revision CAS, unique open-attempt and reservation/run
constraints. It intentionally excludes queued origins. Do not weaken that
exclusion, add an unrelated queue-start table, or claim that a queue event
read creates authority to launch a Workflow run.

## What the existing data can (and cannot) establish

The queue shadow journal's `queue_prompt_accepted` event hashes the accepted
command payload and model parameters. It is an admission replay receipt,
not the final editable queue head. A legitimate queue edit changes the
payload under the same logical message ID. The subsequent
`queued_prompt_materialized` V1 event hashes only version, kind, message ID
and queue-after-count. It intentionally retains its first sequence/hash on
same-ID reconstruction after a user-row deletion. It is a first historical
materialization fact, not an immutable current-body or dispatch receipt.

The exact body acknowledgement merged in #804 stores a queue-specific digest in
the materialized message metadata. That protects scoped same-ID body retries
while the row exists. Its digest is **not** bound to an immutable first
materialization generation: the row may be deleted and recreated, and its
new digest may now accompany the old V1 event. No composition of those two
fields can retrospectively establish the original body or release.

The disposable PostgreSQL fixture records the original admission and actual
first materialization, synthesizes a legacy restored queue and deleted
transcript row, uses the real queue-edit helper, and materializes a different
`/plan` body. The actual V1 events remain identical even though the
current message's queue-specific body receipt changes. The original admission
replay still returns its same historical receipt, and a different same-ID
admission is refused. The real direct-ingress ledger rejects the queue-origin
message before and after both materializations, without increasing its
revision or inserting an attempt. The fixture does not claim that every
production route permits the exact synthesized ordering.

The separate retained-release fixture demonstrates that an SDK start can
throw after actual queue commit, while the run record and correct-release
delivery exist. Neither a thrown start nor absence from a single read proves
no durable run or queue delivery. The existing unverified-dispatch state
retains its reservation and does not authorize retry. It must not be bypassed
by a second start authority.

## Required staged shape before a queued producer can be wired

1. Evolve the existing journal/attempt admission boundary to record a **new
   explicitly versioned, immutable queue materialization generation**. Bind
   exact owner/session/chat/ownership epoch, logical message and queue
   mutation identity, canonical body/model/reasoning digest, and committed
   first materialization sequence. Allocate a monotonically increasing
   materialization generation under the existing journal/chat lock, within
   the owner epoch; persist that generation and digest in the immutable
   journal itself. A committed generation is never recycled for a deleted
   or rebuilt row; an owner epoch change invalidates the old binding. A
   commit-acknowledgement loss is lookup/reconciliation only. A legacy V1
   event cannot be upgraded merely by hashing today's row. Define explicit
   user action or quarantine for ambiguous old rows.
2. Extend the same existing single-open-attempt authority with an explicit
   queued-origin discriminator and immutable materialization reference.
   Atomically under owner/session/chat authority: confirm queue head and
   body, materialize exact user row, remove head, reserve origin and attempt
   generation, acknowledge commit. Resolve conflicting direct/queued
   admission under the same locks. Legacy direct attempts must not be
   retrospectively reclassified. No release selector comes from request
   metadata or mutable row attributes.
3. The trusted controller must supply the independently verified **current
   serving** release and held admission generation for a new queue-origin
   turn. Only a genuine continuation uses the predecessor's retained
   release. Do not derive the current release from the predecessor process,
   a SHA assertion, a mutable Workflow attribute, or `deploymentId: latest`.
4. Reserve at most one dispatch ordinal before any external SDK effect.
   Preserve the attempt if commit acknowledgement, start acknowledgement,
   or exact run ownership is uncertain. Resolve by the retained authority
   and exact World observation; a positive run release alone does not prove
   the owner/body. No automatic queue restoration or second dispatch after
   the external boundary. Subsequent user cancellation requests may close
   admission but cannot erase an ambiguous reservation. Recovery that relies
   on retained Hooks needs independently attested retention/capability and
   real fencing.
5. Do not activate until previous producers and workers are fenced,
   independent reviews and migration/replay/crash/rollback tests pass, and
   current and retained release workers have an authoritative, durable
   controller binding. A source/test patch is not deployment evidence.

These fields and authorities are not present together in the current
repository. Consequently this checkpoint introduces no start-intent ledger,
no additional write authority, migration, runtime routing, or activation
switch. It is unsafe to ship one that fabricates the missing bindings.

## Reproduce

Use the existing disposable-local PostgreSQL fixture convention:

```sh
QUEUE_CONTINUITY_TEST_PORT=<local-fixture-port> bun test \
  apps/web/lib/db/queued-start-intent-evidence.postgres.test.ts
```

The fixture derives its own test DB, creates synthetic messages and queue
records, invokes the real application queue and ingress database paths, and
drops only that database. It never launches a Workflow, model, sandbox, or
external service.

## Staged V2 receipt, without a start producer

The additive 0119 migration allows event version 2 only for the existing
`queued_prompt_materialized` kind. The existing unique
(chat, kind, command/message ID) index covers both V1 and V2; historical V1
facts cannot be upgraded or coexist as another V2 generation. The exact event
payload hash binds owner, current owned session, chat, enrolled ownership
epoch, message ID, canonical queue body/model/reasoning digest, queue-after
count and the existing journal's committed per-chat sequence. Only this
committed sequence is a generation. An allocation rolled back before its
event commits is not evidence and may be allocated again.

A minimal adjunct lifetime-binding relation links the exact message row and
journal generation by foreign keys. The message FK cascades on deletion,
but the first journal event remains; even an identical reinserted message
and copied metadata cannot reacquire that generation. This relation is
receipt evidence only, not a new start or admission authority. The staged
lookup also verifies the actual row body against the server-owned witness,
exact current enrollment scope, event kind/version/sequence and binding.
A message row from another chat, archived/read-only/changed ownership,
changed body/model/reasoning, missing binding or unavailable read is not
authority. No retrospective receipt is generated. Arbitrary privileged DB
modification is outside this application contract.

An explicitly supplied internal staged option in the existing dequeue
transaction (no runtime caller or environment activation switch) adds the
V2 preflight. It requires exact scope, enrollment epoch/revision and
selected head ID, an interactive inactive chat, existing queue acceptance,
no conflicting/open attempt, and no prior V1/V2 materialization event.
Under owner SHARE, session SHARE and chat UPDATE, it reserves only a local
receipt callback bound to that transaction and exact canonical preparation.
The callback executes only after an acknowledged first user INSERT and
head removal, atomically allocating the journal generation, writing its V2
event and binding the exact row lifetime. If an insert, journal or binding
is suppressed or fails, the entire transaction rolls back; the lookup
operation is read-only. Lost commit acknowledgement leaves the committed
receipt recoverable by exact lookup; no replay mutation.

Existing ordinary queue materialization and shadow V1 producers do not
invoke this staged option. Runtime still lacks the release controller,
queued-origin attempt producer and old-worker admission fence. A legacy
writer may still attempt a later ordinary queue operation on the same
message; this staged receipt is not a replacement for that fence and does
not permit dispatch. Do not enable it merely because the fixture passes.

Migration 0119 is one atomic DDL statement in both migration paths. It
preserves all V1 event shapes, validates exact completed PostgreSQL 17
catalog structure on replay, and fails closed on drift. Fresh and replay
both take the message table's FK lock before the journal lock, fail fast
with NOWAIT on known table locks and try the migration advisory lock without
waiting. Incidental DDL/catalog waits are capped at one second (or an
existing stricter timeout), with session settings restored and the entire
migration rolled back if busy. A busy live writer is a retryable release
blocker, not permission to continue partial DDL. Legacy chat message
reads/column projections are unchanged; no payload content is duplicated
in the journal, and only the staged path adds indexed receipt queries and
one narrow row binding. No active producer or production migration has
been enabled by this source work.

## Staged admission-only composition

A separate internal fixture entry point in the existing ingress foundation
accepts only a new turn, not regeneration or continuation, from a verified
V2 receipt. It uses the existing owner SHARE, session SHARE, chat UPDATE,
epoch, revision and single-open-attempt authority. It recomputes the
materialization receipt from the server-owned exact body and settings
within that very transaction, locks the exact current row SHARE NOWAIT,
and checks the supplied generation and attempt payload hash against the
immutable journal/binding. A V1 event or a reconstructed same-ID row
cannot pass. A malformed or reintroduced live queue item remains
unverified. An earlier V2 generation without a matching terminal attempt
must not be bypassed by a later one. This uses an indexed existence check
without transferring historical transcript content.

No new table/authority or schema change is required at this stage. The
existing attempt stores the exact V2 event digest as its payload hash for
a new turn; the V2 materializer already rejects prior attempts for the
same message, and ordinary direct admission rejects existing queue origin
facts. Direct receipt replay now also refuses queue origin facts. Staged
receipt replay verifies the same immutable lifetime proof again, so a
lost admission-commit acknowledgement can recover the original pending
attempt, but deletion/recreation or an uncertain read cannot. Explicit
owner Stop remains available for that exact attempt even if the message
lifetime is no longer verifiable.

This is a deliberately narrower interim step than item 2 above. It does
not atomically create the attempt during initial dequeue, establish global
order against the legacy producer or independent direct turns, or persist
an explicit versioned origin discriminator for future effect transitions.
A surviving V2 journal fact is enough to quarantine this staged admission
from direct prepare/reserve/gate paths; all those paths remain unavailable
for queued attempts. The release/controller must still supply the exact
current serving release, durable origin binding, old-worker fencing and
atomic producer handoff before any effect transition is introduced. No
runtime caller, routing flag, dispatch, SDK call, deployment or automatic
fallback is added.

The caller-owned inputs are detached synchronously before transaction setup.
TypeScript readonly alone does not guarantee immutability across awaits.
The queue verifier closes over the canonical prepared witness from a deep
copy of the body and exact scalar settings/scope; it checks that the
transaction's locked scope is identical. The admission rechecks the
returned receipt identity, generation and digest against the immutable
decision target. This also protects the standalone receipt lookup and
prevents a later caller mutation from redirecting the admitted message.

## Staged queue preparation, not reservation

An internal, unwired prepareStagedQueueIngressFoundation now verifies the
same immutable V2 origin against the exact already-admitted attempt under
the existing owner/session/chat and current message-row locks. It requires
the new-turn mode, exact command ID, user message ID, payload hash,
materialization generation, entitlement, revision and current attempt.
Its canonical detached body/settings witness is prepared synchronously
before any await and recertified against the original lifetime binding
in the transaction. No new attempt table, schema field or separate
authority is introduced.

A successful staged preparation advances only the existing attempt's
pending-to-prepared CAS. If the commit acknowledgement was lost, an exact
retry at the immediately previous revision can return the already-committed
receipt for the same current prepared attempt, only if its receipt is
still verified and there is no reservation, run, gate, revoked entitlement
or legacy owner. The retry cannot mutate state or constitute a second
authorization. Terminal, stale or reconstructed origins do not qualify.
Explicit exact Stop remains available.

**Reservation stays unavailable.** The direct prepare and effect
boundaries still exclude queue-origin facts. Even a syntactically valid
release-bound reservation witness is not a current-serving controller
attestation; the native database fixture proves such a witness cannot
reserve a staged prepared queue attempt. The existing Node 24/Workflow SDK
and actual disposable Postgres World fixture continues to demonstrate
old-release continuation affinity and a committed queue effect whose caller
lost the acknowledgement. That demonstrates the need for a real
controller; it does not prove the serving release for independent queued
work or that an unknown start can be repeated safely.

The stage is not mounted on a runtime route or producer. No dispatch SDK
call, model call, release promotion, fallback, migration or live activation
is added. Atomic first queue materialization + admission handoff, explicit
origin discriminator, current-serving release control, and old-worker
fencing remain prerequisites for any actual reservation or execution.
