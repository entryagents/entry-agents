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
