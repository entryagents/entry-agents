# Entry self-host release supervisor v2 (source candidate)

A reusable, serialized release transaction for a same-VM application deployment.
It is intentionally separate from candidate artifacts and from the application
database. One root-owned host operator controls migration and service promotion;
the application uses its existing database, Workflow World, credentials and
ingress. No new production VM or database is required by this design.

This is a **source candidate, not an installed production launcher**. It
implements coordination and a bounded local command transport, but no real
host-side authority adapter is bundled. It may not replace the existing
launcher until the adapter is separately implemented, reviewed, installed
by the host owner, and exercised against a disposable representative host.

## Normal path

1. Verify exact current main, required checks, immutable staged artifact,
   approved release intent, compatible rollback artifact, actual current
   serving deployment and the required operator configuration.
2. Hold a single persistent exclusive release lock; close new turn admissions.
   All current and retained producers must honor one shared fence. Drain
   nonterminal executions, unresolved starts, jobs, hooks and writer leases.
   Preserve queued prompts and predecessor-affine continuations.
3. Verify an actual fresh recoverable backup under the held fence.
4. Stop the exact predecessor web service under the held fence. Confirm
   the old unit, process tree and ingress listener are no longer serving;
   record that observation independently before migration or candidate startup.
   Retained Workflow workers are not interchangeable with the web service and
   must remain subject to their own drain/continuation evidence. A failed or
   ambiguous stop never authorizes a start.
5. Execute the exact candidate's normal migration runner in its bounded
   self-host mode, using independently authenticated direct DB identity.
   Verify exact expected before/after journal and actual catalog. Unknown
   commit results must be reconciled by observation, never blindly retried.
6. Start the exact selected artifact using its pinned runtime, deployment ID,
   retained configuration and queue bindings; verify process and product
   readiness. No rebuild on the production host.
7. Verify traffic serves that exact release before re-enabling admission.
   Re-read the live state before recording completion.

Each phase is durably recorded as pending **before** any effect. It is only
marked confirmed after independent postcondition observation. A process death,
failed response or timeout cannot yield a second migration/invocation: the
supervisor only observes pending work on restart. A negative or unknown
observation refuses further effects. Completed attempts can only be replaced by
an independently verified matching successor; completed evidence is archived.
There is no arbitrary force flag, receipt generator, DNS changer, SQL
interpreter, credential exporter, or candidate-controlled hook path.

### Recovery

The recovery path is itself a separately verified, journaled sequence: restore
the retained predecessor, verify the predecessor, then reopen its admission.
It does not reverse database migrations. The trusted adapter must first prove
that the exact predecessor is compatible with the actual schema, ambiguous
effects are reconciled, no newer turn was admitted, and the correct fence is
still held. Unknown schema, provider, process, or admission state blocks
recovery; it is not treated as permission to restart an old worker. Once
recovery begins, forward rollout cannot resume. An already completed forward
rollout requires a separately enrolled release rather than this recovery path.

## Operator boundary (not implemented here)

Install the supervisor and its Python modules from a reviewed source into a
root-owned directory outside all application checkouts and staged artifacts.
The CLI only checks fixed root-protected paths and uses a fixed local hook
executable; it does not install files or change the existing launcher.

- `/etc/entry-release-v2/intent.json`: root-only operator-provided exact
  attempt, previous SHA, target SHA, artifact SHA-256.
- `/var/lib/entry-release-v2`: root-only durable state.
- `/etc/entry-release/promoter.lock`: the existing canonical host release
  lock, deliberately shared with the previous operator path. The adapter must
  additionally confirm that every legacy launcher and admission route honors
  the same fence. Do not create a second production release lock.
- `/usr/local/libexec/entry-release-v2-host`: separately installed verified
  authority adapter, root-only, not included in this source candidate.

The local hook accepts one of generation, authorize, authorize-observation,
authorize-recovery, completed, apply, or observe as its method argument and
bounded JSON on stdin.
Its response must contain exactly method, intent, generation, step,
rolled_back, result, and (for observe only) evidence SHA-256. All responses
must echo exact bindings; result values are `verified` for generation and
authority checks, `returned` for apply, or `complete`, `not-applied`,
`unknown` for observations. Binding equality and an evidence digest provide
correlation, **not authentication or permission**; the host adapter must
authenticate intent independently, read authoritative state and enforce
atomic preconditions for each effect. The generation allocator must be
stable for the same intent and cannot invalidate the prior generation before
the new attempt is durably enrolled. Observation checks must bind the exact
previously authorized attempt without requiring the original effect
preconditions to remain true after the effect. It must be part of an already trusted
operator boundary. No arbitrary caller-supplied command, app environment
import, or raw evidence flag may be used.

The host adapter stays accountable for real GitHub required-check policy,
artifact signature/seal, provider backup evidence, current and retained
Workflow workers, atomic generation/admission fencing, exact migration
authorization, verification of real process/service identity and safe
routing. It must serialize with any existing launcher. Releasing the local
process flock on a crash does **not** reopen admission or relinquish a durable
host fence. It must authenticate and reconstruct that exact fence on restart.
All adapter operations should be bounded and idempotently observable. Handle
orphaned operations explicitly; do not rely on killing a process to imply its
database/remote effect was absent.

Only after independent conformance verifies these guarantees should the
operator retire the previous launcher. Do not run the code against live Entry
until the real adapter and the full maintenance/recovery rehearsal exist.
The old launcher remains available throughout development.

## Tests

Linux, Python 3.12+ and standard library only (uses POSIX flock,
process groups and waitid without reaping the child leader):

```sh
python3 -m unittest -v
```

Unit fixtures exercise the loss-of-acknowledgement matrix (2,048 combinations),
each phase refusal, pre-effect failure, invalid receipt, unavailable
observation, lock conflict, conflicting attempts, durable journal recovery,
predecessor recovery, protected transport output bounds, malformed responses,
deadline, cleaned environment, child-group termination and actual local
process death after effects and at atomic journal publication boundaries for
predecessor stop, migration, and candidate start.
The effect and data fixtures are synthetic; the crash tests are not
power-loss or production storage verification. A separate test runs the
real local subprocess transport with a disposable SQLite fixture and
verifies a fresh backup, exactly one migration, preserved old data and
identity-mismatch refusal after completion. SQLite is not Entry's production
PostgreSQL; this is a transport/coordination test, not migration equivalence.
The separate same-host listener fixture exercises real disposable local
processes on one loopback port: interruption after predecessor web exit,
lost new-process start acknowledgement, blocked port bind, no replay, and
retained worker continuity. This is not systemd, Boxd, or production admission
conformance. No provider, production DB, paid AI call, or Entry user data is
touched.
