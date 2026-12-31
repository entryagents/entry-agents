# Boxd workspace lifecycle and admission

Entry has two separate limits: the customer's plan entitlement and the
provider's physical capacity. An expired, retained workspace can occupy the
customer's slot even when Boxd has spare fleet capacity. A missing workflow
lease is not proof that the VM is gone.

## Incident signal

On 2026-12-31 a completed workspace remained present and running after its
idle deadline, and a different project on a one-workspace plan was blocked.
The deployed release did not permit ordinary verified deletion. Seven
overdue idle-looking database records were observed; this is not a count
of verified live VMs or safe deletion candidates.

## Required release invariants

- Record an explicit cleanup state, reason and retry deadline independently
  of the active turn. Reconcile it even when the chat is closed.
- Account for physical machine identity separately from session references.
  Admit new work only when the physical capacity and customer entitlement
  are available. Never reclaim a workspace merely because a timer expired.
- A durable cleanup claim must cover every writer, including detached
  background work and all shared session references. Verify quiescence
  before producing a current backup.
- Publish an immutable, independently verified R2 archive before issuing the
  normal deletion request. Preserve the last recoverable archive until the
  replacement has been verified. A failed backup must never be advertised as
  success.
- Persist a provider-bound deletion receipt before dispatch. A timeout or
  missing observation is not proof of deletion. Clear capacity atomically
  only after verified provider absence and exact receipt reconciliation.
- Wake a queued request when the slot is freed; retain previous chat output
  and project isolation. A retry must not start another VM while its prior
  reservation could still be in flight.
- Keep the production hosting machine outside workspace cleanup. Retain
  an explicit protected identity and fail closed on ambiguous ownership.

## Verification

Use disposable isolated workspaces and synthetic customer records. Test
ordinary expiration with no browser connected, simultaneous work and
cleanup, detached jobs, backup failures and restore verification, an
ambiguous provider response, process restart, duplicate delivery of lifecycle
events, and concurrent queue admission. Check the provider inventory,
database state and restored content together. Verify that the original
workspace and completed output remain recoverable.

Until the full sequence has been proved, keep the existing verified-delete
safety restriction rather than silently overriding the user's entitlement
or clearing live references. Report overdue retained counts as diagnostics,
not as permission to stop any machine.

## Shared-plan last-worker candidate (staged)

A last-worker signal is only a candidate, not proof of process termination.
The immediate scheduler checks the exact terminal chat run, the workspace
generation observed while that run was alive, the currently eligible shared
plan, all locked aliases, queued prompts, active streams, managed jobs,
commands and unresolved admissions. Before stream settlement, a single
database read captures the exact group activity and inactivity deadlines
while the originating stream still owns the chat. That evidence is persisted
as a Workflow step result or carried by the original Stop callback. A
delayed notification cannot sample new values after settlement, even if
the chat status timestamp changes. The candidate must match that exact
observation, and carries it into the actual cleanup claim and archive
receipt transactions. Missing or stale proof preserves the ordinary
inactivity timer; a newer completed manual operation invalidates the
candidate even when the lifecycle version is unchanged. Legacy workflow
results with no originating version retain the original ordinary kick.
The existing model-admission step carries an explicit shared-plan hint,
and the existing live runtime/tool-demand result carries an exact non-host
canary-machine hint. Only when both are true and the originating generation
is known does the workflow dispatch a new capture step. Gate-off, higher
plans and legacy results with absent hints do not pay for this dispatch;
the actual candidate and cleanup claims still recheck current eligibility.

This first slice only uses an **empty** active lifecycle slot on the same
physical workspace. It never clears a sleeping or unconfirmed scheduler to
make room for a new one. If every alias already has a scheduler, ordinary
lifecycle evaluation remains authoritative, so the first slice alone is not
immediate cleanup for every workspace. The verified-delete gate remains
independent: disabled ordinary deletion launches no new immediate workflow.
A rejected or unknown SDK start is not permission to forget a lease.

### Next: durable wake of an already-owned lifecycle run

The next protocol must retain exact machine/group ownership and persist a
coalesced last-worker intent under the same owner-before-session lock. Bind
each intent to the exact existing scheduler token, physical identity, group
activity observation and a monotonically deduplicated event. Deliver the
notification from a durable outbox; the worker races its existing deadline
with a server-only ownership-bound hook (see the Workflow SDK's
[shared patterns](https://github.com/vercel/workflow/blob/main/skills/migrating-to-workflow-sdk/references/shared-patterns.md)).
A notification is only a wake signal. Re-read and fence the intent against
the current owner, plan, version, aliases, activity and all consumers before
claiming cleanup. Use the ordinary deadline as a fallback for lost delivery,
old workers lacking the hook, or stale intent; never infer non-admission
from age, cancellation requests or an unknown start acknowledgement.
Test wake-before-sleep, wake-after-sleep, replay, duplicate/late delivery,
competing admission, plan upgrade and a completed manual operation using
the pinned SDK and local Workflow PostgreSQL World before enabling it.

Detached process quiescence, verified backup/restore, exact provider deletion
receipt and confirmed absence remain separate requirements. This candidate
cannot make an untracked background process safe to stop.
