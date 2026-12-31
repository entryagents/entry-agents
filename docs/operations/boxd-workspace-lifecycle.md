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
