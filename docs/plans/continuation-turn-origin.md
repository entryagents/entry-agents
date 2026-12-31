# Persisted continuation turn origin

Long turns hand off to successors with an empty `messages` payload and load
the durable chat history. Previously the successor looked for the initiating
user's slash command in that empty payload and checked the guided-frontend
trigger on the assistant response instead. This could resume a Plan Mode
turn with Build tools or lose its per-turn guided instruction.

A persisted successor now requires a unique exact active assistant ID and a
unique immediately preceding conversational user ID; it never scans
through an earlier real assistant to recover an older Build prompt.
New handoffs propagate the exact original user ID and a versioned,
server-owned receipt of the original slash-command Plan and explicit
guided-trigger booleans in the successor payload, including staged handoff
digest verification. A successful duplicate-ID insert/no-op at ingress
does not prove identical persisted content. Before claim or runtime
preflight, the successor independently reclassifies the durable row and
requires exact equality with both recorded booleans. A same-ID Plan to
Build change, a guided trigger change, missing or malformed receipts,
origin mismatch, or malformed user parts fails closed. The receipt does
not duplicate prompt text or claim cryptographic body equality; a different
body with identical classifications is outside this policy guarantee.
Legacy unmarked handoffs have no proof of Build permission; only immediate,
unambiguous read-only Plan adjacency is permitted. Consecutive users
without an origin ID, or an unmarked Build continuation, fail closed.
The loader preserves the authoritative database row ID and role, even for
legacy full-message envelopes. It rejects contradictory or malformed
row/envelope notice flags. Only an assistant with an actual compact-notice
ID prefix, matching role and identity, valid compaction counts and the
server notice text shape can be ignored; legacy envelope-only notices
remain supported. This structural classification is not a cryptographic
proof of provenance for arbitrary historical data. Legacy direct adjacency
is evidence from durable ordering, not an independently persisted turn
receipt; new handoffs supply the explicit original ID and policy receipt.
The successor's model projection ends at
that active assistant: a later unrelated user row cannot become an input or
change the resumed turn's policy. Existing direct-turn policy and handoff step
sequence remain unchanged; the new successor argument changes the serialized handoff receipt. Missing or ambiguous origin fails before model
selection or stream claim, closes its stream, and attempts only its exact
owner-guarded stream and billing cleanup.

Tests use synthetic messages and an isolated loopback PostgreSQL projection
of real chat message columns. The actual workflow fixture proves the Plan
and guided options, ordinary Build, compaction notice, old assistant
boundary, malformed notice, same-ID policy drift and later user cases;
the isolated DB fixture proves exact ordered row identity and a stale
nested-envelope case. Existing workflows with durable serialized steps
must remain on their pinned prior release; the corrected valid successor's
model-step arguments intentionally differ. Do not replay old-run histories
on a different release or assert an already running old Plan turn has
adopted this fix.

No schema migration or new runtime network call is introduced.
