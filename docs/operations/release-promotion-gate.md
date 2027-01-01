# Offline release promotion evidence contract

The self-hosted release controller is not implemented in this repository.
`ops/selfhost/promotion_gate.py` is a dependency-free, offline decision
boundary for a future trusted controller. It does not authenticate evidence,
read GitHub, acquire a lock, access secrets, manage workers, run migrations,
or switch traffic. It must not be exposed as an authorization endpoint.

A controller should supply observations from its own trusted participants:

| Evidence | Binding and meaning |
|---|---|
| Intent | Verified controller-issued release intent, exact target and previous serving SHA, attempt and independently recorded artifact digest |
| Main | Fresh authoritative repository main SHA, not a SHA reported by the candidate |
| Checks | Complete required successful check set for that exact commit, independently verified |
| Candidate | Same attempt, sealed artifact bytes/digest, runtime identity, health, migration compatibility or approval, retained rollback |
| Admission fence | Same attempt, current serving SHA, exclusive release generation, new admission closed, old workers quiesced, durable state retained, known zero active runs and unresolved claims |

The evaluator accepts exact typed controller evidence values; raw mappings,
subclasses, partial objects, extra fields and malformed values are not an
alternative serialization or authentication mechanism. Wrong shapes return an
explicit refused decision. A caller must authenticate and parse its evidence
before constructing these values. Missing evidence is a refusal, not a
permissive default. A successful
result is **ready for atomic revalidation**, never authorization to promote.
The adapter must prove freshness and provenance, including exact released
artifact bytes, health of the actual staged runtime, authoritative activity
counts and a durable exclusive fence. Controller booleans are not
cryptographic proofs; unauthenticated or replayed input must not be trusted.

Under the durable release-owner lock, a real controller must bind all reads
to its attempt, recheck current-main and serving identities, verify the
exact fence generation remains held, and perform an idempotent, fenced
compare-and-switch with durable acknowledgement. If those guarantees cannot
be established, leave the previous release serving. Pending claims must not
be deleted to satisfy this conservative gate. A separate existing admission
and reconciliation process must safely resolve them.

After switching, a controller must verify exact live SHA and product readiness
before marking activation successful, with a previously retained rollback
path. If main advances during the operation, serialize against its authorized
release intent rather than promoting an obsolete artifact. This module does
not implement those controller transitions; it is intentionally uncallable
from any current deployment path.

Local synthetic checks:

```sh
python3 ops/selfhost/promotion_gate_test.py
```

No networking, build, provider deployment or production data access is needed.

### Offline retained-release routing evidence

The disposable PostgreSQL release identity fixture uses the pinned Workflow
5.13.2 SDK and Postgres World 5.9.0 on native Node 24 (the self-host runtime)
to start synthetic runs on two exact deployment IDs. The pinned CI Bun
1.3.12 wrapper launches a credential-free Node child when an explicit
`QUEUE_CONTINUITY_TEST_PORT` is provided; without a disposable port this
native fixture is explicitly skipped. Direct Bun 1.3.12 hook resume fails
before queue enqueue because its sealed-box X25519 deriveBits is unsupported;
we do not mock encryption or claim hook proof on that runtime.
Dedicated Graphile workers acknowledge synthetic queue deliveries only; they
do not execute Entry workflows. With the current release worker still active,
the fixture stops the old worker, resumes the old run's retained hook from
the current World, observes the durable hook event and old deployment queue,
then restarts the old worker. Only the matching release worker receives the
old wake. The fixture also distinguishes the initial old delivery from the
later resumed wake; startup recovery may add deliveries, so this is not an
exactly-once execution claim.

This proves local queue affinity under the tested non-invoke configuration,
not old-code replay equivalence, old/new admission fencing, trusted host
configuration, or actual production routing. Both exact immutable releases'
compatible workers, encryption keys, queue namespace, application runtime and
World database must be retained until their durable histories drain. The
external controller must establish this with independently verified release
and worker evidence; merely examining a current serving SHA or queue counts
is insufficient.

Run only against freshly initialized disposable localhost PostgreSQL:

```sh
QUEUE_CONTINUITY_TEST_PORT=<local-fixture-port> bun test \
  apps/web/lib/workflow-postgres-release-identity.postgres.test.ts
```

The child opens a synthetic loopback fallback endpoint and asserts it was
never called. Workers receive only the registered fixture payload; no model,
provider/host operation or real Entry workflow executes.

### Retained predecessor versus independent queue admission

The read-only `observeRetainedRunRelease` adapter uses the pinned PostgreSQL
World's exact run ID, compiled workflow name and immutable deployment field.
It requests `resolveData: "none"` and never consumes serialized prompt data,
mutable run attributes, or client-selected release identity. Unavailable or
mismatched evidence remains unverified. The predecessor ID and workflow name
must be selected by the existing owner-bound application continuation receipt,
not supplied by a request.

The same native SDK fixture demonstrates that a continuation dispatched from
a retained old-release World stays pinned to the old release, while an
independent queued turn dispatched by the separately selected current-release
World stays on that current release. It also injects loss of the queue
acknowledgement **after an actual World enqueue commits**: the SDK start
rejects, but the run record and correct-release worker delivery exist.
Consequently a thrown start is not proof that a legacy queued item can be
restored and dispatched again.

This evidence is not a release controller. Current independent queued launch
still calls the compatibility SDK alias from the predecessor worker and uses
legacy dequeue/start/claim/restore. The app has no durable independently
verified serving-release authority, no queued-origin attempt producer binding
the exact materialized body under that authority, and no atomic protocol
between separate application and World databases. A future trusted current
producer must be bound to that application's durable admission under an
exclusive release gate. It must reconcile ambiguous SDK outcomes without
re-dispatch, and not infer either absence or owner identity from deployment
or mutable attributes alone. The new read-only observation does not authorize
anything, change current runtime routing, or enable a gate.

## What current-serving authorization is still missing

The application and pinned SDK have distinct, useful identities, none of
which proves which release a new independent user turn may enter:

| Existing evidence | What it actually establishes |
|---|---|
| Build helper and artifact verifier | Operator-provided immutable SHA, matching Next build/deployment IDs, checked sealed bytes and expected digest from the trusted transfer receipt. No serving-state observation. |
| Web health route | A responding process; its response contains status and timestamp, not authenticated artifact identity, readiness or release generation. |
| Postgres World startup validation | The process's own release marker, deployment-specific queue and permitted configuration agree. Valid current and retained processes can coexist. |
| Authenticated self-host ingress | User session, public origin and atomic request-rate limit in a separate ingress database; no release election or admission fence. |
| Native World run/release observation | An existing exact run's immutable deployment. This is retained predecessor evidence, not the serving release of new work. |
| V2 queue receipt and app ingress attempt | Exact owner epoch, session/chat/message/body/settings, materialization generation and one current admission revision. The receipt has no externally attested serving generation. |
| Release-bound reservation digest | Exact equality of asserted scope, attempt, payload and release identity; not authenticated selection or activation. |

The release promotion evaluator remains offline and no authenticated
controller, monotonic serving-generation record, traffic switch or atomic
release/admission fence is implemented by that module. Staged queue
materialization/admission/preparation are source evidence only, not runtime
producers.
World configuration or a SHA asserted by a worker does not fill the gap:
both old and current workers need correct immutable identities to coexist
for retained continuations. Nor can the repository main SHA or a healthy
candidate be equated with the currently serving artifact.

Two additional local counterexamples make this distinction concrete:

- The actual pinned SDK fixture validates both old and current immutable
  build/worker identities. With both workers accepting synthetic fixture
  deliveries, the repository's unmodified queued-start alias invoked on the
  retained producer defaults to that old deployment. On the pinned Postgres
  World, the SDK's special "latest" value also resolves to that producer's
  own deployment, because this World exposes no latest-deployment resolver.
  Both durable run records and actual matching worker deliveries confirm the
  same old release. A separately selected current producer can correctly
  target its own release, but only after a trusted authority selects it.
  No real Entry workflow or provider is executed.
- The new disposable application PostgreSQL fixture creates an actual V2
  materialization and exact admitted/prepared attempt. The same saved receipt
  and attempt produce two different, internally consistent candidate
  reservation digests when given two immutable release identities. Both
  pass the existing checksum equality helper, which intentionally does not
  identify the serving release. The actual existing ingress adapter refuses
  either candidate even after the exact staged preparation; no reservation,
  run or gate is persisted and the prepared attempt revision does not change.

These are negative authority tests, not a production incident reproduction,
nor an authorization to create any new queue dispatcher. They do not alter
the legacy start paths.

### Minimum future authority and acceptance contract

The existing application attempt CAS must remain the single turn/admission
authority. A trusted release controller outside this currently unimplemented
boundary must independently establish the current serving artifact and a
monotonic, exclusive **serving generation**, under its durable release gate:
observed routed artifact SHA and sealed digest, exact compatible compiled
workflow manifest/worker, independently verified readiness, retained rollback
and closed/fenced old independent-admission paths. Environment variables are
only the process's claimed identity; a stable trust root or controller-owned
authenticated storage/transport must distinguish the current producer from
retained workers.

For a new queue turn the controller-issued witness must be bound to the
exact existing prepared admission: owner/session/chat/ownership epoch,
attempt and command IDs, user message ID, canonical payload hash (including
the model/settings), committed V2 materialization generation, exact ingress
revision, selected release SHA/deployment ID and artifact/compiled-workflow
identity, serving generation and one reservation ordinal. Its issuer and
scope must be independently authenticated, freshness established and replay
prevented. No prompt body or release selection supplied by a browser,
predecessor worker, mutable run attribute or caller-computed digest can
stand in for this witness.

If using a signed grant, use a controller-owned signing trust root configured
outside request-controlled values; bind every field and a unique nonce with
an explicit short validity window. Signature verification alone does not
establish that its generation is still current or that it has not been
consumed. If using an authenticated controller-owned record instead, the
same scope, generation, exclusivity and replay requirements apply. The
application-side reservation CAS must atomically validate/consume this
authority and retain the binding alongside the existing attempt before any
external effect is possible. The controller's promotion and reservation
admission must be serialized against the same generation, including already
granted but not-yet-observed attempts; otherwise a check-then-start window
remains even with correct signatures. The current application and Workflow
World databases are separate: a cross-store SDK start is not part of the app
transaction. An unknown acknowledgement must preserve the reservation and
permit only exact owner/run reconciliation, never automatically restore or
re-dispatch the queued item.

A genuine continuation is different: its owner-bound predecessor receipt
authorizes an exact retained deployment and compatible workflow, with no
permission to start independent turns from that retained worker. A current
release switch must not move an already-owned predecessor's continuation.

Before wiring runtime start, require a disposable conformance suite that
uses two actual immutable SDK/World deployments and real app CAS:

1. Both process configurations/build identities are valid; authenticated
   controller identifies exactly one current-serving generation. Independent
   turn enters only the current producer, while the exact retained
   predecessor continuation reaches only its retained worker.
2. Reject a missing, malformed, unsigned/unauthenticated, stale, replayed,
   wrong-generation, wrong-owner/epoch/body/settings or scope-changed grant.
   A healthy old process, its configured SHA, "latest", mutable attributes
   and main SHA cannot substitute for the current grant.
3. Force controller promotion/drain and admission contention around the
   app CAS; assert no stale-generation independent reservation, no parallel
   incompatible producer, and no re-used ordinal after rollback/restart.
4. Inject app commit-ack loss and actual SDK queue-commit-ack loss, worker
   crashes/restarts and unavailable/mismatched observations. A committed or
   uncertain reservation is retained and reconciled against exact run owner,
   deployment and immutable input identity. No additional start is
   authorized from absence or timeout alone.
5. Verify old-worker continuation confinement, durable rollback generation
   and safe refusal after ownership, entitlement, message lifetime or queue
   generation changes. Assert no live provider or model work in the
   conformance fixture.

No proposed exact serving grant is implemented in this repository yet. The
tests below prove only the insufficiency of existing identity evidence.

Run the added negative authority fixture only against disposable localhost
PostgreSQL, alongside the SDK fixture documented above:

    QUEUE_CONTINUITY_TEST_PORT=<local-fixture-port> bun test apps/web/lib/db/serving-release-authority-evidence.postgres.test.ts
