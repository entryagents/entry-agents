# Known-candidate recovery policy prototype

This is a pure, dependency-free policy and synthetic fault matrix. It is
not wired to the running application, a provider, a database mutation, R2,
or a recovery worker. It grants neither release nor publication permission.
Foundation migration 0102 records some, but **not all**, of the evidence
required by this prototype.

## State machine

| Evidence state | Allowed next decision |
| --- | --- |
| Legacy or no receipt | Quarantine; operator diagnosis only. |
| Reserved without actual dispatch | Existing exact owner pre-dispatch release rules only; this policy grants no release. |
| Dispatched, no confirmed candidate ID | Quarantine; provider-authoritative settlement and positive identity proof required. Never create another VM or infer absence from age, a 404, or origin workflow completion. |
| Confirmed direct-create candidate receipt, origin still running/unverified | Wait. |
| Confirmed candidate, terminal origin but unresolved provider/guest effects | Wait, retain allocation. |
| Confirmed candidate, every prerequisite proven | Staging only on the exact recorded existing machine ID/name. |
| Staged archive verified with matching candidate/bytes/SHA/path checks | Reuse staging, no second extract; still no publication/release authorization. |
| Any changed identity, incomplete evidence, active writer, alias, failed staging, or revoked entitlement | Deny; preserve receipt, candidate and archive. |

The policy returns a deterministic first denial reason or
`eligible-known-candidate` with the exact candidate and staging disposition.
A future execution layer must treat it as a prerequisite, not a capability
token or authorization to act after state changes.

## Integration contract for a future worker

1. Bind verified owner/session/receipt/original token and canonical workspace
   digest, lifecycle version and expected runtime identity. Require a
   separately owned, fenced recovery claim under user/session/receipt locks
   plus global provider identity serialization. No inferred legacy fields.
2. Prove the exact origin run terminal with an authoritative receipt and
   independently settle both provider calls and guest workspace writes. A
   workflow status alone is not settlement. Confirm candidate never
   published from durable history, not simply current empty session pointer.
3. Establish exact explicit HTTPS endpoint, cluster zone, provider account
   digest and organization scope. Use authoritative read-only provider
   lookups for the original ID and name, validating that they refer to the
   same object, exact actual size and isolation. Unknown scope is a refusal.
   Verify no alias across all owners/reservations, no active chat/command or
   lifecycle writer, and current entitlement. Repeat evidence checks
   immediately before each mutation under the recovery claim.
4. Require the exact original immutable archive generation, workspace/source
   machine identity, owner/project/session scope, unique write ID, SHA-256
   and positive exact byte count. Verify conditional create-once metadata and
   read back actual content. A negative HEAD does not settle an earlier PUT.
   Retain the previous verified generation; never replace a pointer until
   independently verified content and a future pointer CAS.
5. Only the exact existing candidate may receive staging work. No new create,
   resize, deletion or blind workspace overwrite. Validate all archive paths,
   symlinks, file types, expansion limits, byte count and SHA before
   extracting into a separate staging directory. Preserve prior workspace.
   Persist a staged receipt bound to candidate ID and exact archive identity.
   Reuse verified staging rather than rerunning extraction. Unknown,
   interrupted or failed staging remains quarantined.
6. Publication/release needs a separate reviewed transaction and proof of
   verified initialization/restore, exact unchanged receipt and owner,
   provider identity, no aliases/writers, and a successful fenced pointer
   and session publication. That is intentionally outside this prototype.

Current pinned SDK 0.2.14 has no create idempotency key or immutable label
field; its retry/timeout semantics do not settle an ambiguous dispatch.
Current Boxd docs describe immutable `machine.createdSpec`, distinct from
editable labels. A future reviewed SDK upgrade could use a fresh opaque
per-attempt marker in the created spec (snapshot/fork inheritance is not
fresh proof). This can strengthen **positive** candidate identity only;
no-ID, negative lookup, and in-flight ambiguity still require provider
settlement guarantees. Never infer a new create authorization from them.

References: [Boxd SDK machine specs](https://docs.boxd.sh/reference/typescript-sdk#machine-specs),
[Boxd regional name uniqueness](https://docs.boxd.sh/use-cases/oss-integrations/rex),
[R2 consistency](https://developers.cloudflare.com/r2/reference/consistency/),
and [R2 conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/).

## Verification scope

The local deterministic matrix enumerates 4,096 combinations of 12
independent fault axes spanning receipt, origin settlement, workspace,
provider, candidate, alias, publication, archive and staging. Exactly the
all-proven synthetic case is eligible; the other 4,095 are denied. Focused
tests exercise all denial reason categories, no-ID with terminal origin,
principal/region/org changes, immutable archive changes, missing proof,
and verified staging reuse. These are synthetic policy examples, **not**
live provider failure injection or evidence that recovery is operational.
