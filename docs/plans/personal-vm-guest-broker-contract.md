# Personal workspace broker v1: staged mediation contract

**Status: design and negative preflight only.** There is no trusted scoped
guest transport or grant issuer, and no marked workspace can attach. The
existing higher-tier behavior is unchanged.

## Concrete provider constraint

The installed Boxd SDK is pinned by the lockfile to 0.2.14. Its
dist/machines.d.ts exposes machine-level ExecParams and
StreamExecParams: command, environment, cwd, terminal geometry and output
or timeout options; there is no authenticated per-root principal, grant,
or scoped mount operation in the execution request. The SDK's isolation
flag applies to the machine and its network connections, not separate
workspace roots within the machine. Direct commands run as the Boxd user
with passwordless sudo ([Boxd execution integration](https://docs.boxd.sh/use-cases/oss-integrations/uni-agent),
[SDK reference](https://docs.boxd.sh/reference/typescript-sdk)).
Machine-wide file access, port proxies and snapshots are not scoped guest
authority. A root path, checkpoint or process list cannot substitute for
that authority.

The versioned inventory in packages/sandbox/personal-vm-broker-contract.ts
classifies every member of the existing Sandbox interface. The TypeScript
check fails if a future member is not explicitly classified. Unknown member
names are unavailable; all known members still return dispatchAllowed: false.
This inventory is neither an executable dispatch table nor a grant, and is
not exported from the public sandbox entrypoint.

## Known source paths requiring mediation (non-exhaustive)

These are reviewed source paths on which sensitive guest operations occur;
the table is not a proof that every callsite has been inventoried or fenced.
The compile-exhaustive Sandbox member inventory is a separate, narrower
contract. Classification is conservative: any path not migrated to a verified
broker or independently authenticated controller remains unavailable to
personal scopes. Changing workingDirectory alone is not a migration.

| Surface | Current source and mechanism | Required disposition |
| --- | --- | --- |
| Model foreground tools | packages/agent/tools/{bash,grep,glob,read,write,dir-list,archive,fetch,skill,virtual-bash}.ts: raw exec or file access | Allow only individual brokered foreground commands and bounded scope-local file operations after isolation is proven. Tool cwd and path normalization are not authorization. |
| Tool outputs and images | packages/agent/tools/{generate-image,visualize,render-pdf}.ts; apps/web/app/workflows/chat-sandbox-runtime.ts: writes generated binary/text and materializes uploaded images | Scoped writer/reader; choose direct authorized attachment delivery on non-workspace turns. Never start a VM simply because the chat has a prior workspace. |
| Browser / device and preview | packages/agent/tools/{browser,sandbox}.ts; apps/web/app/workflows/chat-sandbox-control.ts; apps/web/app/api/sessions/[sessionId]/{agent-browser,code-editor,dev-server}/route.ts: shell processes, host/PID state, provider domains | Keep deferred. Need separate scoped process identity and authenticated proxy whose routes and access are tied to the same active generation; no raw machine host or port forwarding. |
| Terminal and direct file UI | apps/web/app/api/sessions/[sessionId]/{terminal,files,files/content,skills,diff,diff/patch}/route.ts: legacy connect, raw exec, bounded file helper, diff reads | Broker each operation using server-side session ownership and exact chat/project binding. Deny a request if the generation changed while UI was open. No default global workspace recovery. |
| Git / deployment / credentials | packages/agent/tools/{git-clone,git-status,github-pr-patch}.ts; apps/web/lib/{git/actions,git/queries,github/actions,github/queries}; apps/web/app/api/{github/connect-repo,generate-pr}/route.ts; apps/web/app/api/sessions/[sessionId]/{generate-commit-message,vercel-deploy}/route.ts: raw exec, credential setters and provider work | Local Git operations can be brokered after proof; remote operations and credentials need independent trusted, narrowly authorized handling. Do not forward arbitrary tokens, raw environment or credential setter calls to shared guest code. |
| Detached execution / MCP / subagents | packages/agent/background-tasks.ts; packages/agent/tools/{bash,process,mcp-stdio-sandbox}.ts; packages/agent/team/{worktree,team-board}.ts: background processes, PID/state files, tool subprocesses and team workspace writes | Keep deferred until a scope-owned process/service lease covers all descendants, exact cancellation and durable completion receipts. A foreground process exit is not proof all writers ended; command IDs must not cross scopes. |
| Post-turn and automation | apps/web/app/workflows/{chat,chat-post-finish,chat-sandbox-control}.ts; apps/web/lib/automations/runner.ts: background commits/cleanup/exec, workspace control and environment writes | Use same broker policy and active binding as chat. Delayed old releases must not fall back to raw adapter or acquire authority from a retained workspace. |
| Chat runtime / tool reconnect seams | apps/web/app/api/chat/_lib/runtime.ts connects with default ports and loads skills; packages/agent/tools/utils.ts accepts a lifecycle-provided connectedSandbox or calls connectSandbox, including reconnect after migration | Disallow legacy runtime construction, raw handles and fallback reconnect for personal scopes. Require a trusted broker-provided capability for each operation; text-only turns need neither connection nor skill enumeration. |
| Chat stop | apps/web/app/api/chat/[chatId]/stop/route.ts connects to the retained session sandbox and attempts to kill an active command | Stop only the admitted scope-owned command by exact identity through the broker. Uncertain cancellation retains its writer fence; never stop the account VM because one chat stops. |
| MCP configuration test | apps/web/app/api/settings/mcp-servers/[id]/test/route.ts selects a recent workspace for the owner and connects to test a stdio server | Keep stdio testing deferred until the user explicitly selects an authorized scope and the subprocess receives a scope-owned service lease. A recent same-owner workspace is not authorization. |
| Project plan/size changes | apps/web/app/api/projects/[projectId]/{sandbox-size,sandbox-tier}/route.ts invokes verified Boxd cleanup or legacy archive/destroy/stop and clears stale state | Treat paid entitlement and VM sizing as account controller decisions. Do not let project mutations retire a shared VM or clear marked metadata after a failed legacy attach; reconcile exact owner/generation and confirmed outcomes before both provider and database changes. |
| Session workspace API and delayed archival | apps/web/app/api/sandbox/route.ts POST performs workspace admission/control; DELETE connects and stops; apps/web/app/workflows/archive-sandbox-stop.ts delayed archival connects and destroys/stops | Owner controller only for physical admission/retirement, with release and generation fencing. Archive a logical scope independently and use verified provider absence before capacity release. No legacy stop/destroy fallback. |
| Scope migration and drive configuration | apps/web/lib/sandbox/{migrate-to-project,migration,config}.ts: snapshot/stop and state clearing on project move, command cancellation/pack/restore and fresh connect during migration, legacy per-session drive configuration | Separate authoritative scope transition, scoped archives and prior writer fencing are required. Legacy builders, snapshots, whole-machine copy and drive configuration cannot confer scoped principal authority. Keep all unavailable for marked records until verified; do not clear a marker after a refused legacy operation. |
| Archive and provider lifecycle | apps/web/lib/sandbox/{r2-sandbox-io,workspace-autosave,archive-session,lifecycle,verified-boxd-cleanup,provisioning}.ts; apps/web/app/api/sandbox/{reconnect,snapshot,extend}/route.ts | Scoped archive producer/restore must use separately verified receipts for only the active logical workspace; account controller owns actual VM admission/retirement. Keep legacy machine-wide archive, checkpoints, fork, logs, raw env and guest control unavailable. |

The exact operation inventory distinguishes initial broker candidates,
deferred candidates, account-controller-only operations, derived server
metadata and unavailable raw functions. Controller-only does not mean
already authorized; scope requests cannot stop or resize the owner machine.
No production callsite is wired in this phase.

## Minimum safe implementation and cost

For one-VM entitlements only, retain one existing eligible physical machine
per owner. The trusted controller selects it against the durable owner,
active chat/project binding and exact lease/workspace generation, never
subject to agent or UI supplied workspace IDs. An independently
authenticated, trusted guest broker would provide limited scope-local
filesystem and foreground process operations. Provider machine credentials
must stay outside scope code. No legacy raw exec, files, SSH, preview or
alternate adapter entrypoint may remain available to an attached personal
workspace. The broker must be bootstrapped/authenticated from trusted
state, and prevent code in one scope from accessing its controls, another
scope's data, process or credentials. Process permissions, filesystem
containment, resource limits, and scope-owned teardown must be enforced
by the guest execution boundary, not by convention.

Each prospective operation must bind at least the authenticated owner,
active chat and explicit logical chat/project scope, provider account and
physical machine/create receipt, lease and workspace generation, operation
kind, bounded arguments, unique operation identity and active authority.
The controller retains and checks the admitted generation through dispatch
and completion. A matching metadata observation, archive receipt or
caller-provided success flag does not grant an operation. A stale, unknown,
unverified, expired, or mismatched request is denied; unresolved running
work retains its fence. For an intentional project shared by two chats,
authorization of the common scope is explicit and both chats' operation
identities remain distinct.

A broker in the same verified owner VM avoids an extra concurrently
running VM or a separate service per chat. Start with foreground
operations and no new public endpoints; leave all deferred surfaces off
until proven. If the pinned provider does not support a trusted broker
transport and scope isolation, use the existing compatible legacy
workspace only and queue requests for separate private workspaces until
the previous VM has been positively retired. Never consume a second VM slot
or misreport an empty root as a successful restoration. Existing
higher-tier allocation remains unchanged. No cost saving claim is
justified until a real disposable experiment measures VM uptime, memory,
archive transfer and cleanup.

## Required real acceptance before any activation

Use only a dedicated, explicitly authorized disposable test VM with
synthetic ownership/fixtures, no production credentials, customer data,
live repository or real R2 object keys. Verify provider identity and
broker installation by the controller first; record the actual sanitized
broker results, not a simulated success. A failing or unavailable
capability keeps all scope operations denied. The test must not rely on
path names or process-list snapshots to prove privacy.

1. Grant two distinct private scopes within one synthetic owner VM; place
   separate harmless fixture files in each through the broker. Prove each
   authorized scope sees only its own fixture using real file and foreground
   command operations. Prove unknown scopes, other synthetic owners, stale
   generations, and attempts to read an unrelated root receive denial from
   the actual enforcement boundary.
2. Confirm each execution uses a confined non-privileged principal without
   access to broker control, provider credentials or other scope operations.
   Validate scope-specific process identity and cancellation while another
   scope remains active. No unapproved direct provider I/O, public endpoint
   or guest privilege change is allowed during the test.
3. Revoke a grant and advance the authoritative generation while a request
   is pending. Prove all new stale requests are denied before dispatch;
   distinguish confirmed completion from an uncertain old command.
4. Materialize only the requested active chat/project's verified synthetic
   archive. Observe exact manifest and byte verification, compare a sibling
   scope's before/after state, and ensure text-only turns trigger no
   attachment/restore. A shared project's intended root is joined only
   after explicit project membership; never restore all a project's chats.
5. Separately qualify detached services, stdio MCP, proxy/editor sessions,
   credentialed Git, and archive production only if the same binding and
   lifecycle fences cover their full lifetime. Until then those features
   remain unavailable in the personal VM cohort.
6. Confirm the controller retires the owner VM only once every scoped
   operation has a definitive outcome and the required scoped backup or
   explicit approved failure policy is recorded. Uncertain provider queries
   do not establish deletion or release capacity.

These acceptance checks are future work. Local native tests exercise the
complete-mediation inventory and fail-closed contract only; they cannot
establish real Boxd guest isolation.
