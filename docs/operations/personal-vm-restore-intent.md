# Personal VM restore intent (dormant)

This source-only contract is not a production shared-VM rollout. It does not
change Boxd admission, existing archive writers or restore calls, billing,
workspace lifecycle, or any plan entitlement.

The future runtime must resolve the active chat's binding inside an
owner-scoped, locked registry transaction before calling the selector. The
binding captures the owner, chat, intentional project or private chat scope,
lease generation, and target workspace generation. The selector is not an
authorization check for request data; it checks that the selected registry row
exactly equals that binding. Text-only work returns without reading any of
these inputs. Builder and Scale are excluded.

Immutable future archive keys are:

```text
personal-vm/v1/owners/<owner>/<chat|project>/<scope>/<source-generation>/<write-id>.tar.gz
```

The selected workspace registry provides an exact pointer and explicit source
generation lineage plus the exact canonical checkpoint write ID. No mutable "latest" listing, sibling archive, legacy
session key, sanitized identifier, or provider guessed backup can substitute.
The pointer contains the byte count and SHA-256 expected by the later verifier.
A known saved workspace with missing or mismatched evidence is blocked; only
an explicitly new empty workspace can initialize blank. The attached case
requires registry evidence of a verified restored root bound to the same owner,
scope, lease generation, and workspace generation. Distinct chats may reuse
that root only if their individually authorized bindings identify one intentional
project. Standalone chat scope must match its own chat ID.

Before activation, the persistent registry, old-worker admission fence,
canonical immutable writer, trusted guest restoration and ownership
attestation, provider I/O, and retirement transaction must be integrated. The
future worker must revalidate the exact operation grant immediately before
external dispatch, validate object bytes and authenticated guest receipt, and
publish only with generation/token compare-and-swap. A lost acknowledgement
is uncertain, never evidence to create an empty replacement or release capacity.
No legacy key is migrated automatically.

Tests exercise the pure selection contract, 4,096 combined adverse identity
and pointer mutations, and a local filesystem fixture containing distinct
private and project bytes. That does not establish real R2/Boxd isolation or
provider restoration behavior.

## Offline checkpoint registry bridge

`selectPersonalRestoreFromRegistry` is an uncalled transaction-adapter seam,
not a new registry table or a production R2 consumer. A future trusted caller
passes exact active binding and demand/entitlement evidence. Text-only and
higher-tier work return before touching binding or registry inputs. The
reader receives one frozen exact owner/chat/scope/lease/workspace-generation
binding; it must return at most two rows from a locked query of that binding
and its canonical archive head with strictly positive revision, solely to detect duplicates. It must not list
objects or other workspaces. A saved archive needs a matching independently
verified registry receipt (owner, scope, source generation, head write ID,
object key, byte count and digest). Missing, ambiguous or uncertain evidence
blocks initialization or restore; no sibling or project search is attempted.
An independently authorized project binding may share that one project scope;
it does not confer another project's or private chat's archive. A private chat
within a project must have its own explicit private-chat binding if it is to
restore only its own workspace; no project membership alone selects a root.

The native offline tests use synthetic registry rows to demonstrate the
single-query contract, demand/plan gating, exact scope selection, corrupted
or stale receipts, and explicit blank/attached semantics. They are not proof
of a real transaction, provider-byte verification, filesystem isolation, or
production activation. The future consumer must keep the registry transaction
and operation-grant fencing described above; this bridge does not authorize
provider operations after its asynchronous read completes.

The existing `sessions.snapshot_url`, `snapshot_size_bytes`, and
`lifecycle_version` are session-level legacy metadata, not this registry's
archive receipt or lease generation. `sandbox_admissions` is a capacity
reservation, not a private workspace binding. Do not implement the reader
by treating those fields as evidence. Its prerequisite is a durable,
owner-bound lease/workspace generation and explicit chat binding, an
immutable checkpoint ledger keyed by owner/scope/source generation/write ID,
and a canonical head referencing the independently verified receipt with
bytes and SHA-256. The eventual transaction must lock/recheck both the
binding and head against current entitlement and the operation grant. Test
concurrent head replacement and lease retirement in PostgreSQL before
attaching the adapter; a compatibility backfill must not invent receipts.
