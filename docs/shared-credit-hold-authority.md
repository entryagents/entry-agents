# Shared credit hold and settled receipt authority (STAGED, DISABLED)

Base: exact 0109 schema commit 9652697fc274da8763582a18f143b5745292dff1
and its SQL-only fail-closed correction a47be185d513eb11870b18295f86229a9c5b76e2.
The additive 0110 migration installs empty owner-scoped operation and lot
hold tables plus an owner-qualified unique index on existing credit lots.
No runtime producer imports the staged store, no new wallet charge is
enabled, and the production readiness accessor returns false/null
with no environment override. This is a staged database authority,
not a direct-image activation, entitlement policy, or user-visible change.

0110 executes as one atomic DO under an advisory lock and bounded lock
wait, validates the resulting exact fresh PG17 catalog fingerprint on
fresh creation and replay, and rejects partial/drifted schema. The legacy
reconciler ignores several DDL SQLSTATEs per statement; 0110 converts
these inside the block to non-ignorable P0001 so a rollback cannot be
recorded as completed. No existing credit rows are changed by the DDL.
The composite owner/lot FK enforces attribution in SQL, not only app code.
The disposable actual migrations test verifies existing wallet/carry and
lots unchanged, exact replay with data, a fresh DDL collision rolls back,
partial and drift rejection, owner FK mismatch and concurrent producer holds.

The image and direct-image mode must remain hard-disabled until the
participating-authority and product-policy gates below are actually proved.

## Why the existing image-only claim is not sufficient

An independent disposable PostgreSQL fixture copied the actual in-progress
image store (SHA256 `9700e46c4f660e6a8f88eb3b11a5f0a8ab2a387c1cb97a39cc89d3a438d8319e`)
and schema on the same main. The actual language ledger consumes the same
one cent that the image claim supposedly reserves; a valid image receipt
then cannot settle. In that version unknown claims stopped contributing to
the pending sum and sufficiently old unresolved claims expired from it,
allowing two claims totaling two cents against one cent across chats.
Unknown late receipt and post-dispatch admin revocation also prevented
settlement. Those are **synthetic local reproductions**, not customer
incidents. Existing positive receipt handling correctly posted one exact
$0.0199 cost and one usage row despite duplicate receipt.

A literal debit/refund is not a safe escrow: it would consume the user's
original plan lot, advance global sub-cent carry, affect usage-window
counters, and a regular refund creates non-expiring purchased credit.
Physically moving cents out of wallet/lots without a separate ledger
authority also breaks the existing invariant that active lots sum to
max(posted balance, 0); the existing post-effect language writer can still
overdraw. The staged authority instead maintains an immutable *hold
allocation*, leaving the posted balance/carry/lots unchanged until settlement.
The available amount is distinct from posted balance. Whole-cent holds are
conservative; for any carry in [0,9999] the actual charge for a fixed maximum
in micros cannot exceed ceil(maximum/10000) cents. The aggregate micros
check also accounts for current carry and every active maximum. Held lots
remain the same original lot IDs/expiry; no replacement credit is minted.

## Executable transaction protocol

- Reserve under the same owner-first row lock as the actual ledger.
  Acquire the user row `FOR UPDATE` before sampling the expiry clock, then
  invoke `prepareLots` reentrantly in that transaction. Admission, dispatch
  and receipt settlement all use this post-lock timestamp. An actual local
  PostgreSQL lock-wait fixture confirms that neither admission nor dispatch
  uses pre-lock time when an unchanged lot expires while waiting.
  Freeze owner/attempt/model/tariff digest and positive maximum effective
  retail micros. The caller must have verified an actual upper bound and the
  tariff, not merely estimated token cost. Check micros capacity and active
  original FEFO lot allocation after subtracting every held allocation.
  Bound unresolved attempts/lots and fail closed rather than silently prune.
- One compare-and-set HELD → DISPATCHED permits exactly one external effect.
  Reserve is not dispatch permission: under the owner lock, revalidate
  all original lot allocations, their unchanged expiry and remaining
  capacity, the entire account's outstanding maximum against current
  microscopic carry, and absence of a BLOCKED receipt before authorizing.
  A missing, expired or bypass-consumed allocation, changed carry or
  blocked account denies the effect while retaining HELD for explicit
  cancellation or justified retry. A lost dispatch acknowledgement permits no repeat. HELD-only cancellation
  proves no authorization transition occurred. DISPATCHED → UNKNOWN retains
  the reservation without TTL. This protocol does not itself establish
  provider idempotency or distinguish committed dispatch with lost receipt.
- Verify a final receipt independently of model output/client. Scope its
  identity to canonical provider receipt authority, not a caller-supplied
  string; verify immutable tariff, attempt identity and receipt evidence.
  A valid late receipt for UNKNOWN is permitted. Known zero has a real
  terminal event. Missing receipts remain unknown. Exact terminal replay
  returns stored settlement, not a new debit. A globally unique canonical
  receipt key prevents accidental reuse across owners, including races;
  a concurrent unique conflict rolls back, then a read-only retry can
  discover conflict. No provider replay is allowed.
- Under owner lock, recompute cents/remainder from current carry plus
  final effective micros, verify original unexpired backing of
  ceil(final micros/10000) cents even when the actual debit rounds to
  zero, and ensure the resulting microscopic capacity still covers other
  active holds. Consume only actually debited portions of the original
  held lots, insert immutable usage and exact debit, update carry/posted
  balance and plan pool, and settle the hold atomically. Release unused
  logical allocation by terminal state, not by refund/grant. Exact lower
  final cost therefore never needs a negative correction. Genuine verified
  zero incurs no new liability and can settle after original expiry;
  missing receipt is not zero. Revalidation does not eliminate the
  uncoordinated post-dispatch writer risk; activation remains disabled.
- If known effect exceeds the reserved bound, original due lot expired
  or changed, any allocation was consumed by a bypass writer, or posted
  balance cannot fund exact settlement, retain verified receipt as BLOCKED,
  with no partial debit or reallocation. Block new holds for that account.
  The unresolved verified receipt is an operator obligation, not no charge.
  Do not automatically take a new pass or purchased credit to replace
  expired original plan credit. An explicit finance/product decision is
  required for already-incurred usage after expiry or permanently unknown
  receipts. No such policy or historical adjustment is selected here.

The staged authority deliberately does not say the available balance shown by
current APIs is correct with these holds: only coordinated staged callers
honor them. The actual old language ledger still bypasses the logical holds,
and a regression proves the resultant receipt remains BLOCKED. No
administrator bypass is added; the existing admin exemption remains a
separate policy decision (actual current language admin still records debit).
Post-effect receipt settlement must be based on original authorized dispatch,
not a later role or entitlement read that would erase an incurred effect.

## Participating-authority inventory and release gates

These are actual source paths, not an assertion all calls use the user's
wallet. Every external cost producer needs explicitly classified authority:
user-funded and coordinated, independently platform-funded/capped, or
disabled. No current full-system no-bypass proof exists.

| Producer/mutation | Current source / gap |
| --- | --- |
| Interactive chat and durable continuations, queued messages, session/chat bootstrap | `app/api/chat/route.ts`, `app/api/sessions/route.ts`, `app/api/sessions/[sessionId]/chats/route.ts`, `app/workflows/chat-post-finish.ts` all lead to `runAgentWorkflow`. Current model entitlement/window checks and run-step spend cap are snapshots/in-memory; `runAgentStep` debits after streamed effect via `recordDebit` / deferred failed-debit flush. Must reserve before EACH separately billable dispatch, including setup/SDK/provider retries and continuation. |
| Managed PR review and automation | `lib/automations/runner.ts` also starts shared workflow; admission plan checks are not a durable cost hold. Use same authority, not separate managed budget. |
| Main + parallel subagents and task summary | `app/workflows/chat.ts` subagent guard shares in-memory counters and calls debit after each subagent step; `packages/agent/subagents/summary-synthesis.ts` has direct `generateText`. Verify all model calls and independently metered retries, including final synthesis, bound/sponsorship explicitly. |
| Manual and automated context compaction | `app/api/sessions/[sessionId]/chats/[chatId]/compact/route.ts` guards only its own chat stream, `lib/compact/server.ts` calls `generateText` directly with fallback; `app/workflows/chat-compaction.ts` uses ScaleDown or direct gateway LLM. Direct calls are not shown calling current `recordBillableUsage`; classify and cap as sponsored or coordinate as paid. Otherwise they can incur platform cost outside normal reservation. |
| Additional direct inference | `app/api/generate-title/route.ts`, `app/api/sessions/[sessionId]/generate-commit-message/route.ts`, `app/api/sessions/[sessionId]/checks/fix/route.ts`, `lib/github/pr-content.ts`, `lib/git/helpers.ts`, `lib/chat/auto-commit-direct.ts` call `generateText`. Explicitly classify funding/limits; don't silently bill existing formerly sponsored feature. |
| Priced image | Same step can be inside active main model output/tool execution. Fixed model retail image price is a useful verified bound only if the gateway enforces requested operation, count and price; reserve before dispatch, verify exact receipt, persist artifact separately, finish/retry settlement independent of delivery. No provider repeat after unknown, no paid activation until all user-funded producers coordinate. |
| Sandbox overflow | `lib/billing/sandbox-overflow-ledger.ts` evaluates snapshot then updates balance with `GREATEST(0,balance-debit)` and spends lots; called from provisioning/lifecycle metering. It doesn't honor logical holds. Need an owner-locked shared reservation or independent pre-authorized compute funding; prevent overdraft and keep teardown/verified backup independent of billing. |
| Ledger mutations | `lib/billing/credit-ledger.ts` `recordBillableUsage` positive post-effect accepts debt; `applyLedgerEntry`, `debitUsage`, negative admin adjustments; `credit-lots.ts` expiry, drift repair, plan cancellation/replacement; `process-charge.ts` top-up/renewal. All must respect active allocation/expiry and available capacity or explicitly block conflicting adjustment. No ordinary refund that extends plan expiry. |
| Account display/admission | `getUserBillingState`, `getUserCreditBreakdown`, `getUsageWindowTotals`, model admission/pacing and sandbox runway must distinguish posted balance, pending liability/available, verified settled usage, and purchased/window entitlement. Usage rows count final receipts once, image count not tokens; analytics pre-deal estimates and upstream invoices separate from retail debit. |

On exact main the old `claimUserBillingTurn` and in-memory
`tryReserveCreditForStep` functions have no web non-test admission caller.
Releases/heartbeat comments remain; a self-reentrant/stale lease would not
cover same-turn parallel tool/model spend anyway.

Before activation: audit every actual provider call (including any external
tool provider costs classified separately); pin exact tariff and provider
ceilings; replace/guard **all** old writers and admissions under the owner
lock. Integrate window and purchased balances without double count. Decide
expiry/missing-receipt and admin treatment, then fault test concurrent
providers, plan replacement, top-up, expiry, cancellation, lost ACK/unknown
receipt, orphan ledger, worker crash and multi-workflow admission against
actual migrations. No live paid probes. The staged tables/types/constraints now provide composite tenant FKs,
bounded status indexing, timestamped dispatch/receipt records and exact
catalog migration replay. Provider receipt verification, authorized
runtime admission and recovery, append-only event history, retention and
resource-bound integration still need review before activation.


## Earliest safe direct image command rollout

Direct image commands do not have a concurrent main language callback by
definition, but they still share an account with other running chats,
queued/managed workflows, subagents and metered sandboxes. A one-off
check for "no active chat" cannot prove no unpaid effect or pending debit
exists. The old turn claim helper is unused. A direct image dispatch
cannot be made safe merely by making the image hold real, because old
writers still bypass availability after incurring their effects.

A temporary exclusive account window would only be safe after every paid
producer checks an authoritative owner lock BEFORE dispatch, active and
unknown effects are drained or reconciled, and sandbox metering is
covered or explicitly held. Do not stop healthy existing work or evict
sandboxes to make an image fit. This narrower path would honestly queue
or deny direct images while other billable effects remain unresolved;
it still needs producer-wide admission fencing and safe lease semantics.
The scalable solution is the shared bound reservation protocol using
actual proved maxima per producer, independent of mode. Do not reserve
based on optimistic token estimates or treat provider retries as free.

User-selected/admin-default image model policy and plan-level eligibility
are distinct authorization checks. Freeze the authorized retail tariff
and entitlement version at dispatch; validate ability to fund the exact
image price under owner-locked balance/carry, original lots, purchased
credit bypass and window/turn caps. If entitlement changes after an
authorized dispatch, verified receipt settlement must not disappear;
new dispatch authorization is re-evaluated. The staged module is not
yet wired to authoritative window and plan gates. No activation until
they and every user-funded producer pass actual concurrency tests.
