# Staged image + shared-credit reservation (not activated)

This increment only proves a local atomic reservation candidate. No runtime
caller, no environment flag, no provider calls and no registered migration.
The existing image runtime hard false and shared authority null remain
unchanged. The old image dispatch/ledger functions are untouched.

## Compatibility and migration design

Apply the fixture SQL only in a fresh disposable DB after real 0108–0110.
It creates a separate relation keyed by the **same** imageOperationId,
foreign-keyed by exact (owner, operation_id) to credit_operation_holds's
existing (owner, attempt) unique key. The hold id is obtained from that
unique row, not an independently mutable second pointer. It does not
modify any existing relation or index fingerprint. No legacy
image_generation_attempts row is created, so legacy settleImageDispatch
cannot debit a staged operation. Exact immutable selected size, quality,
quote version, retail micros, policy revision, original scope and prompt
digest (no prompt contents) are persisted. Input is fixture-only,
not authenticated live authorization: current catalog/user/plan/window
and policy revocation must be checked in the real dispatch transaction.

The future production schema should register a reviewed additive migration
with existing project migration fingerprint/metadata rules, and explicit
account deletion/retention ordering for the new FK. The fixture is
one-shot DDL, not a production-replayable migration. Do not modify 0110
fingerprinted structures or backfill invented tuple/quote evidence for
historical rows. Provide legacy read/settle compatibility and cutover
fence for _all_ image callers before any runtime activation. Staged admission rejects preexisting legacy attempts for that operation or logical message and blocks unresolved legacy claims. Reverse fencing is not implemented: an uncoordinated legacy writer could still create an attempt after a staged commit. This must be eliminated before any runtime caller is enabled. All application-side
activation and migration changes require separate tests.

## Transaction authority and limits

The extracted reserveStagedCreditTx executes the original balance,
carry, state, lot and allocation checks unchanged within a transaction
owned by the compound caller. The caller first locks the same user row
and checks legacy and same-message identity, then calls exact reserve,
verifies the returned persisted hold under lock, inserts claim. Insertion
failure rolls back every hold/allocation write. Duplicate ACK returns
observation only, never permission to dispatch. An orphan hold is a
conflict, changed prompt/tariff/revision conflicts, changed tool ID for
same logical message is held, and existing unresolved legacy image denies.
Different messages and users may compete through the same shared
reservation authority, not a global single-chat gate.

This increment deliberately does **not** implement dispatch, provider
receipt reconciliation, settlement or artifact delivery. Do not call
the generic transition helper based on a returned reservation. The
next implementation must bind exact staged claim + confirmed live
entitlement and immutable price + same owner authorization, acquire
sole dispatch authorization and persist intent before external call.
Lost ACK remains unknown; no reissue. Exact Gateway no-dispatch refusal
receipt needs explicit authority for release, never assume cancellation
from empty row/timeout. Only verified Gateway receipt and private
artifact read-back permit atomic shared-credit settlement plus image
usage event/asset state, never legacy settleImageDispatch or a second
billing ledger debit. The actual gateway winning-dispatch/receipt,
whole-system legacy writer coordination, old-run and Stop fencing,
owner-authority and provider attestation remain blockers. No production
activation or guarantee of global no-overspend from this increment.

## Local tests and status

Run the new staged-image-credit-claim.postgres.test.ts with a disposable
loopback PostgreSQL 17 port via QUEUE_CONTINUITY_TEST_PORT, plus the
existing shared-credit-hold-authority.postgres.test.ts and
image-dispatch-store.postgres.test.ts separately (Bun module mocks).
Test creates a unique synthetic DB, uses the tracked migrations through 0111,
forbids all fetch, verifies same-ID concurrent reserve, exact hold scope,
changed prompt/revision/quote and new tool ID same message denied, separate
message capacity, language-vs-image competing holds, injected claim
insert failure rolls back hold+lot allocation, retry after rollback,
legacy unknown and settled-but-delivery-unproven message blocks, no dispatch or debit/legacy attempt. Disposable PostgreSQL 17.12 fixture passed the atomicity test and existing shared authority regression. Run the actual app TypeScript check and format before release; these checks do not authorize a production migration or enable generation.
