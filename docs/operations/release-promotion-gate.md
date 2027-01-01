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
