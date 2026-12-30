# Staged Boxd metering intent (not active)

## Why this is needed

Current `lib/sandbox/lifecycle.ts` calculates a teardown slice from
`lastActivityAt`, not verified physical uptime. It calls
`reconcileSandboxOverflowCharge` after provider deletion; a settlement
failure is logged and the workspace is still retired. That is appropriate
for cost containment, but not sufficient for durable charge recovery.
The current ledger uses `Date.now()` in its overflow reference, which
is not a stable settlement identity. The cycle summary additionally
estimates usage from workflow duration and current sandbox references.
Neither establishes exact delivered physical compute.

The existing `packages/sandbox/boxd/provider-costs.ts` adapter distinguishes
metered estimates by machine and time window from separately posted
organization-level charges. A posted organization charge cannot simply
be assigned to one customer. Metered cost, Entry retail tariff, included
vCPU allowance and wallet debit are distinct.

## This increment

The candidate uses the real persisted verified-delete marker and archive
binding, plus exact owner, physical machine and all session alias versions.
It records a provider-scope digest, exact private machine ID and the
digest-only deletion marker (no credential or prompt), one durable
attribution across aliases, before destructive reference publication.
Only the canonical alias ID and lifecycle version are persisted, never
arbitrary caller metadata. The protected hosting machine is excluded. The disposable test exercises actual Drizzle and
PostgreSQL transactions with the real marker encoder/decoder. Concurrent
retry, conflicting owner/generation, missing alias, mismatched machine,
transaction failure and replay after alias clearing are covered.

A marker establishes deletion *intent*, not provider completion. The
existing cleanup adapter still must independently establish provider deletion
and archive readback. This candidate cannot invoke or authorize provider
deletion. Its staged read-only reconciliation path uses the captured
private lookup identity after alias clearing. A positive exact provider
verification publishes `deletion_confirmed_meter_unconfirmed` atomically
after checking the original binding again; a timeout, scope mismatch,
incomplete meter or database fault does not publish the new state.
The disposable test invokes the real SDK verification logic against a
synthetic authenticated adapter. It also verifies concurrent retries,
lost publication, conflicting binding and protected host rejection.

The additive fixture schema preserves old digest-only rows as
`meter_unconfirmed`; missing lookup identity is never guessed. These
rows need explicit independent recovery. No billing event is created
and no credit is charged. Deletion verification is not a final meter
cost, so cost remains unconfirmed in both states.

## Next integration before activation

1. Atomically persist immutable physical allocation attribution before
   clearing provider handles, including all non-normal cleanup pathways
   and manual/failed deletion cases. Keep the protected hosting VM
   separate. Ensure the provider scope cannot be changed by a stale alias.
2. Move compute metering to a verified provider-scoped identity and
   non-overlapping intervals or monotonic counters, with gap/overlap
   detection. Retain unknowns; do not bill generic missing or incomplete
   provider evidence as zero. Persist exact plan window and retail pricing
   at admission; never infer paid compute from last chat activity.
3. Reserve overflow compute capacity before paid allocation, with exact
   interval bounds, and renew only from spendable shared capacity.
   Included usage requires a separate atomic allowance reservation.
4. Store immutable provider meter evidence and canonical retail settlement
   receipt with the same owner lock, and atomically settle using the shared
   credit authority. The customer receipt is not the provider's org invoice.
   Recover lost acknowledgements by exact receipt lookup, not another debit.
5. Metering recovery must be durable and independent of sandbox destruction.
   Unknown cost must not retain the VM; cleanup and financial reconciliation
   are separate state machines. Current catch-and-log behavior is not
   adequate for the coordinated cutover.
6. Prove concurrent paid effects, boundary intervals, expiry, retry after
   process death and faulted meter reads before enabling the shared
   credit authority or image generation.

This increment remains outside the migration registry and has no
production caller. It is not an enablement or a cost report.
