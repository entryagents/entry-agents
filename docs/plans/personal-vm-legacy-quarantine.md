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

## Provider-side preflight

A marked session must also be rejected by each provider's legacy state builder
and direct connector, before it can be rewritten or dispatched. The provider
registry reports `scopedGuestExecution: false` for every current adapter;
this capability declaration is not a guest operation grant.

Boxd's currently pinned TypeScript SDK (0.2.14) exposes machine-level
`exec` and `streamExec`; the options include a command, environment and
working directory, but no root-scoped authenticated guest principal. Its
`isolated` machine flag controls machine/network isolation, not chat roots
inside the same host. Boxd describes direct commands as using the machine
user with passwordless sudo ([execution model](https://docs.boxd.sh/use-cases/oss-integrations/uni-agent),
[SDK reference](https://docs.boxd.sh/reference/typescript-sdk)). A different
cwd, mounted disk or verified archive receipt alone cannot prove a private root.

A future trusted guest execution boundary must bind every operation to the
durable owner, active chat/project scope, physical machine receipt and exact
lease/workspace generation, authenticate the guest independently of
agent-writable state, and enforce least-privilege filesystem, process and
credential isolation across all command, file, preview and lifecycle writers.
The current adapter cannot provide that authority. Do not turn on shared
private-root attachments until it has been demonstrated end to end.
Until then, keep the existing one-VM entitlement and reuse only the existing
compatible legacy workspace; other private scopes must wait for eligible
verified cleanup before a separate VM can be admitted. Do not allocate a
second simultaneous VM for a one-VM plan or treat a blocked attachment as
permission to create an empty root.
