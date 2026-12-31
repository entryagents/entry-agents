# Dormant personal checkpoint object-integrity proof

`verifyPersonalCheckpointObject` is a dormant adapter using Entry's existing
SigV4 request signer and a separate native Node 24 HTTP(S) byte verifier.
The existing live fetch verifier is unchanged. It accepts only the exact independently
selected owner, workspace scope, source generation and write ID, with a
canonical `personal-vm/v1/owners/...` key, positive bounded byte count and
strict SHA-256. Invalid scope/identity or budget is refused before HTTP.
The expected identity, canonical key, byte count and digest must all come
from the trusted registry head and its authorization, and exactly match the
offered pointer; never request data or a mutable latest-object listing.
The adapter requires exact `x-amz-meta-write-id`, HTTP 200, exact streamed
byte length and SHA-256, refuses redirects, and aborts over-limit streams.
It returns a frozen data receipt, not a grant or a registry publication.
The dormant verifier requires actual Node 24, refuses Bun or other runtime
versions before any request, and uses one dedicated no-pool request with
explicit response, request and socket destruction on every terminal path.
HTTPS uses explicit certificate validation and the native hostname check;
plain HTTP is accepted only at literal 127.0.0.1 for the fixture. A total
240-second deadline covers headers and body; a shorter fixture timeout may
be provided to prove the same cancellation path. The byte cap is checked
as chunks arrive. There is no retry, redirect, or alternate object search.

The fixture packs three distinct real local tar.gz archives: two private
chat scopes and an intentionally separate project scope. A loopback-only
HTTP server accepts the existing Entry SigV4 signer's GET requests with
synthetic key strings and returns those bytes. Tests prove the exact key
is used, never a sibling object, and reject missing/wrong write metadata,
invalid scopes, HTTP partial/error/redirect responses, incorrect content
length, digest mismatch, truncated bodies, and oversized chunked streams.
Exact chunked responses without a length header remain verifiable. The
fixture checks signature headers, not a real R2 credential or R2's signature
validation service. The pinned Bun 1.3.12 fixture originally showed a real
transport defect: AbortSignal, reader cancellation and released lock still
left the loopback socket draining another 16 MiB after refusal (diagnostic,
not a production measurement). The pinned Bun test now checks zero requests
from the unsupported runtime and launches the actual native Node 24 fixture
with a credential-free environment. The held oversized/timeout streams prove
real socket disconnection before server EOF. A self-signed HTTPS loopback
server also proves explicit TLS rejection even with an intentionally unsafe
ambient TLS flag in the fixture process.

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
