# Dormant personal checkpoint object-integrity proof

`verifyPersonalCheckpointObject` is a dormant adapter to Entry's existing
signed R2 GET digest verifier. It accepts only the exact independently
selected owner, workspace scope, source generation and write ID, with a
canonical `personal-vm/v1/owners/...` key, positive bounded byte count and
strict SHA-256. Invalid scope/identity or budget is refused before HTTP.
The expected identity, canonical key, byte count and digest must all come
from the trusted registry head and its authorization, and exactly match the
offered pointer; never request data or a mutable latest-object listing.
The adapter requires exact `x-amz-meta-write-id`, HTTP 200, exact streamed
byte length and SHA-256, refuses redirects, and aborts over-limit streams.
It returns a frozen data receipt, not a grant or a registry publication.

The fixture packs three distinct real local tar.gz archives: two private
chat scopes and an intentionally separate project scope. A loopback-only
HTTP server accepts the existing Entry SigV4 signer's GET requests with
synthetic key strings and returns those bytes. Tests prove the exact key
is used, never a sibling object, and reject missing/wrong write metadata,
invalid scopes, HTTP partial/error/redirect responses, incorrect content
length, digest mismatch, truncated bodies, and oversized chunked streams.
Exact chunked responses without a length header remain verifiable. The
fixture checks signature headers, not a real R2 credential or R2's signature
validation service. The HTTP client may retry an interrupted connection to
the same key; no alternate key or redirect is authorized.

This proves byte integrity, not that the independently expected bytes are
a safe, correctly scoped archive. A matching SHA does not prove archive
format, tar traversal safety, provenance, completeness, or a successful
restore. The future trusted writer must verify actual archive/guest scope,
canonical object creation and immutability (conditional write, authenticated
provider receipt and no-overwrite guarantees), and maintain durable operation
claims and verified checkpoint ledger publication. The future restorer must
obtain a new exact operation grant, use bounded download of that immutable
object, verify archive format and safe extraction into a scoped guest root,
and attest actual guest restoration before publication. No current runtime
caller, R2 write, provider access, sandbox creation, or migration is added.

Run the loopback fixture with no cloud credentials:

```sh
bun test apps/web/lib/sandbox/personal-vm-checkpoint-object.test.ts
```
