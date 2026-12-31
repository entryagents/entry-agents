# Personal VM legacy quarantine

The staged personal VM registry and bounded R2 verifier do not yet authorize
a private guest workspace root. The existing Boxd runtime uses a global
workspace path, a legacy reuse policy and machine-wide checkpoint/cleanup.
Using a future marked per-chat or project workspace with those entrypoints
would bypass the required root and generation binding.

Reserve the existing `personalWorkspace` state marker (including malformed
or null values) as an explicit fail-closed boundary. Session read normalization
retains that marker even on an unknown or malformed provider discriminator,
instead of treating it as permission to provision a fresh legacy workspace. The legacy provider
factory rejects it before dispatch. Chat bootstrap does not advertise its
path or cached legacy skills; demand, compatibility restore, provisioning and
lifecycle must not act on the marked state. The ordinary text-only startup
contract remains metadata-only. Legacy reuse excludes observed marked physical
handles and their aliases; admission retains their capacity rather than
evicting them, even when a legacy target aliases the same marked handle. Verified cleanup and workspace checkpoint publication refuse
an observed marked member of the locked same-machine group, even when the
selected session is unmarked. Existing unmarked workspace policy is unchanged.

This is a quarantine, not an activation or a new privacy boundary. No marker
producer, registry migration, per-root guest access grant, or provider
operation is enabled. The existing legacy aliases are not newly isolated.
Production admission must continue to block activation until scoped guest
operations, ownership registry revision, provider identity, archive format
and byte verification, restore receipts and all lifecycle/alias writers have
an end-to-end fencing contract. Observed alias checks are not a global writer
fence. Keep prior Workflow releases pinned to their exact artifacts until
drained. No production data, sandbox, R2 or credentials are required by
the synthetic provider and disposable PostgreSQL tests.
