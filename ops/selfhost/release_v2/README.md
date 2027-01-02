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
   serving deployment and the required operator configuration. Verify the
   installed migration-only capsule and dedicated executor access before
   closing admission; the real owner adapter must call the read-only registered
   input check and require independent execution/dependency evidence.
2. Hold a single persistent exclusive release lock and maintenance generation;
   close external admissions and admission publishers, including every cron or
   timer that can deliver starts. Perform a **preliminary** drain of known
   nonterminal executions, unresolved starts, jobs, hooks and writer leases.
   Keep legacy workers able to drain while observing; their direct Workflow
   SDK aliases do not honor an in-code release gate. A zero snapshot at this
   point is not an atomic fence. Preserve queued prompts and predecessor-affine
   continuations.
3. Stop the exact predecessor web service under maintenance and independently
   confirm its unit, process tree and ingress listener no longer serve. Then
   separately authenticate the full remaining retained producer inventory and
   stop those exact legacy writers with independent exclusion and reactivation
   checks. The second phase must include any non-web legacy writer and refuse
   unknown or unauthenticated members; it never authorizes arbitrary stops.
   Confirm all legacy writers, not just the old listener, are durably excluded
   before going further. Any ambiguous partial stop must be reconciled.
4. Under that held exclusion, observe **final** disposition of both actual
   durable stores with independent read-only evidence, including nonterminal
   runs, locked or future jobs, unknown or unresolved hooks, claims and writer
   leases. Keep saved prompts, run histories and exact bindings. Refuse any
   unexpected work, unknown outcome or outside writer; do not delete work or
   write synthetic terminal state to pass. Two database snapshots alone cannot
   establish a fence. Verify a fresh recoverable backup only *after* this
   final disposition, under the same durable exclusion. Revalidate the
   exclusion and evidence for every subsequent effect.
5. Execute the exact candidate's normal migration runner in its bounded
   self-host mode, using independently authenticated direct DB identity.
   Verify exact expected before/after journal and actual catalog. Unknown
   commit results must be reconciled by observation, never blindly retried.
6. Start the exact selected artifact using its pinned runtime, deployment ID,
   retained configuration and queue bindings; verify process and product
   readiness. Candidate startup embeds producers too; keep external admission
   closed and verify candidate effects before opening. No rebuild on the
   production host.
7. Verify traffic serves that exact release before re-enabling admission.
   Re-read the live state before recording completion.

Each phase is durably recorded as pending **before** any effect. It is only
marked confirmed after independent postcondition observation. A process death,
failed response or timeout cannot yield a second migration/invocation: the
supervisor only observes pending work on restart. A negative or unknown
observation refuses further effects. Completed attempts can only be replaced by
an independently verified matching successor; completed evidence is archived.
Journal contract version 2 explicitly refuses old unversioned or differently
versioned journals, even if terminal or their prefix looks identical. Their
backup-before-writer-stop receipts cannot be interpreted as proof of the new
boundary. Preserve them for independent owner reconciliation; do not clear,
relabel, or automatically migrate them.
There is no arbitrary force flag, receipt generator, DNS changer, SQL
interpreter, credential exporter, or candidate-controlled hook path.

### Recovery

The recovery path is itself a separately verified, journaled sequence: restore
the exact authenticated predecessor writer set, verify that set, then reopen its
admission. It does not reverse database migrations. The trusted adapter must
first prove that the exact prior artifacts are compatible with the actual
schema, all ambiguous effects (including a partial retained-writer stop) are
reconciled, no newer work was admitted even internally, and the correct fence
is still held. Unknown schema, provider, process, or admission state blocks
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
  additionally verify the actual maintenance controls, complete writer
  inventory and durable exclusion, not assume that legacy admission aliases
  honor the lock. Do not create a second production release lock.
- `/usr/local/libexec/entry-release-v2-host`: separately installed verified
  authority adapter, root-only, not included in this source candidate.

The local hook accepts one of generation, authorize, authorize-observation,
authorize-recovery, completed, apply, or observe as its method argument and
bounded JSON on stdin. Every request includes integer contract_version 2.
Its response must contain exactly contract_version, method, intent, generation,
step, rolled_back, result, and (for observe only) evidence SHA-256. All responses
must echo exact bindings and the same integer version; an old hook cannot
silently participate in the changed sequence. Result values are `verified`
for generation and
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

### Fixed systemd effects (adapter component only)

`systemd_effects.py` provides bounded fixed-unit stop/start and migration
invocations under a mandatory independently trusted effect guard. It validates
registered unit digests and loaded metadata, rejects pending systemd jobs,
checks exact service and listener identities, and rejects a migration executor
that cannot traverse/read the fixed immutable inputs. `systemd_observation.py`
provides separate process/listener observations. Neither module grants effect
authority or establishes a durable writer fence. The actual owner adapter must
verify the complete legacy writer set and external trigger exclusion, backup,
actual migration dependency and dedicated executor access, exact DB identities,
and postconditions. `migration_capsule.py` builds a deterministic migration-only archive from
an independently registered exact release: pinned migration source and journal,
plus required runtime package files. Its archive/manifest are not authority.
The fixed migration WorkingDirectory is the separate SHA-bound capsule, not
the app tree. The owner must install it with independently verified manifest
and dedicated executor access. `check_preflight` checks all registered inputs
without service effects, before external admission closes; the checks repeat
at stop/migrate. Do not relax the release seal. No installation or activation
is provided by these modules.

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

Unit fixtures exercise the loss-of-acknowledgement matrix (8,192 combinations),
each phase refusal, pre-effect failure, invalid receipt, unavailable
observation, lock conflict, conflicting attempts, durable journal recovery,
predecessor recovery, protected transport output bounds, malformed responses,
deadline, cleaned environment, child-group termination and actual local
process death after effects and at atomic journal publication boundaries for
predecessor stop, retained-writer stop, final durable-disposition check,
backup, migration, and candidate start.
The effect and data fixtures are synthetic; the crash tests are not
power-loss or production storage verification. A separate test runs the
real local subprocess transport with a disposable SQLite fixture and
verifies a fresh backup, exactly one migration, preserved old data and
identity-mismatch refusal after completion. SQLite is not Entry's production
PostgreSQL; this is a transport/coordination test, not migration equivalence.
The separate same-host listener fixture exercises real disposable local
processes on loopback: interruption after predecessor web exit, retained
writer stop/failure/crash/lost acknowledgement, post-stop unresolved-work
refusal, writer reactivation after backup refusal, lost new-process start
acknowledgement, blocked port bind and no replay. The saved prompt/disposition
state in that fixture is synthetic. This is not systemd, Boxd, or production
admission conformance. No provider, production DB, paid AI call, or Entry
user data is touched.

Fixed-systemd fixtures also exercise mode-based dedicated executor access,
pending start jobs, registered identity/digest failures and refusal before stop;
these are not a real systemd manager or production-host conformance test.

Capsule packaging fixtures verify a deterministic allowlist and manifest,
reject traversal, missing dependencies, scan failure, malformed journals and
size overflow. An isolated migration rehearsal on the exact staged source
closure used PostgreSQL 17.12 with synthetic pre-0119 records and applied 0119
exactly once across two runs; old message and event records survived. This is
not verification of a production database or installed host authority.
