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
