# Boxd personal VM: safe rollout acceptance

This first slice is an admission/publication prerequisite, not the complete
personal VM architecture. It limits new legacy-root Boxd aliases on the
effective non-admin Free/Sprint plan to one exact, compatible physical
machine; uncertain allocation, cleanup and retained identities remain held.
It does not make distinct projects share today's fixed workspace root, and
does not change deletion authority. This prerequisite remains draft: the
provisioning consumer checks eligibility before token setup/queue cancellation,
then before provider connect. Boxd checks returned physical identity and vCPU
before any wake, and rechecks membership immediately before paid wake. A
higher-tier alias also rechecks current entitlement at wake in case of
mid-flight downgrade, without changing its physical allocation policy. A
rejected check performs no create/start/wake/resume. However these checks are
passive, not a durable grant spanning the provider call: old or uninstrumented
writers can still change membership after the last check. Do not enable new
cross-project sharing or deletion on that basis. The bounded cross-owner check
catches observed conflicts and owner→ordered group locks serialize cooperating
writers; neither proves new/legacy writers cannot publish later. Active compatible aliases continue to share,
while strict legacy ambiguity can increase capacity refusals until migration.
Existing account-level standalone chats with no repo or project scope are
intentionally still one legacy root; this is NOT distinct-project privacy.
Partial or conflicting repo metadata cannot establish a new alias.

## Target

- Free/Sprint: exactly one account-owned 1-vCPU/4-GiB execution VM when
  workspace work is needed (zero when idle). Chats are lazy; text-only
  work must not allocate a VM. Builder retains three physical VM slots and
  Scale retains six slots/eight active vCPUs with present project allocation.
  Review isolation is not waived by any plan. On a one-VM plan an isolated
  review, if entitled, must wait for the account slot rather than borrow
  interactive credentials or create another VM.
- Separate durable account storage from VM lifecycle. One account-owned
  volume, attached at fresh-image VM creation according to Boxd's host-local
  single-attachment constraint, contains opaque project workspace roots.
  Prove exact ownership and mount before publication. Per-project immutable
  R2 archives carry exact owner, project/workspace generation, machine
  incarnation, bytes and digest. Never restore a backup across projects.
- Keep all project execution, file/content/Git/editor/preview tools within
  distinct unprivileged project runtimes and their individual workspace and
  port scopes. A different cwd alone is not isolation: current Boxd guest
  exec can run as root, so agent code must not control host-level commands,
  shared secrets, other project mounts, or the trusted lifecycle supervisor.
  Use local project tool caches only where correctly scoped; do not persist
  unrelated home content or provider credentials in a project's R2 archive.
- An account VM lease generation is acquired under the same owner lock as
  existing physical admission, with exact provider ID and durable allocation
  receipt. Project/session alias publication merely attaches the already
  admitted lease: no extra VM allocation or duplicate billing. Every admitted
  workspace task, detached/background job, preview/editor writer and
  termination is bound to the generation. Retain unknown dispatch evidence;
  stale/cancelled/restarted workflow messages must not release newer leases.
- After the **last** legitimate active workspace lease ends, including
  failure/cancellation, retire its exact generation promptly. Trusted guest/
  server drain and admission fencing must cover editor and detached process
  writes as well as chat markers. Preserve independently durable project
  bytes and verify current backup/flush, exact detachment and provider
  deletion. An unconfirmed outcome holds the deletion receipt and capacity;
  neither a heartbeat timeout nor a stale database alias is authority.
  If a provider hard delete timer is available in the pinned adapter, arm it
  only after a one-way fully fenced retirement with independently durable
  data, never on an active or uncertain VM. Do not globally flip the
  existing verified-delete canary restriction.
- Meter physical usage once per provider account/VM incarnation and immutable
  usage interval. Aliases/turns are attribution metadata, not withdrawals.
  Reconcile provider receipts and settlement idempotently; neither session
  duration nor a wall-clock-generated reference proves billable usage.
  Preserve the existing tier quotas and billing separation.

## Durable registry and next implementation boundary

A single account-owned lease row is not sufficient by itself: lease generation,
provider allocation receipt, workspace generation and writer operations must all
be bound to each other. Use the following durable schema (not introduced by this
passive prerequisite):

- `account_vm_leases`: unique owner + provider account scope, independently
  unique provider scope + exact VM ID; generation UUID; verified immutable create
  receipt (provider account, region, physical ID/name, resource shape), volume ID,
  lifecycle state and retirement receipt. A name-only or legacy ambiguous record
  cannot be imported as a verified lease. Keep uncertain records until
  reconciliation proves the outcome.
- `account_vm_workspaces`: owner, immutable project/workspace ID, generation,
  exact lease generation, opaque guest namespace ID and scoped credentials
  reference. A composite FK verifies owner+lease-generation; a unique key covers
  owner+workspace-generation. Same-account standalone chats initially have an
  explicit legacy-workspace binding, not implicit project identity. No DB root
  path or guest input can substitute for server-verified ownership.
- `account_vm_operation_grants`: owner+lease-generation+workspace-generation,
  unique operation ID and owner token, kind, phase (`reserved`, `dispatched`,
  `settled`, `uncertain`), provider evidence, claim/settlement timestamps. All
  actual writer entrances (including process spawn/terminal, preview start,
  direct editor write, backup or migration) must claim the same durable lease
  before mutation. Only a verified terminal outcome or a proven undispatched
  reservation may clear a claim. Stale timer/heartbeat is not proof.

Acquire in one short transaction: owner lock → ordered lease/group lock → exact
workspace/job identity → validate entitlement and compatible admitted physical
slot → insert operation grant. Revalidate exact provider physical identity
and transition `reserved`→`dispatched` in a second short transaction after
passive lookup immediately before mutation. Perform provider I/O outside the
transaction. Publish/settle against the exact generation/token in one
transaction; after timeout or lost acknowledgement mark `uncertain`, never
free capacity or repeat the dispatch blindly. Retirement holds the same owner
and generation lock, verifies no active operation grant, rejects new claims,
and records a one-way retirement intent before trusted quiescence and deletion.
An upgrade/downgrade never releases old-generation operations or reassigns the
VM to another account. Older worker versions must be fenced at ingress and
drained before enabling the protocol. The actual Boxd provider create/restore,
file/exec, cancellation, cleanup and all background writer paths must consume
this authority; a registry table with no consumers is not an implementation.

## Legacy migration and transitions

Do not attach a new volume over the old workspace or silently rebootstrap an
unknown filesystem. Existing live root-disk VMs continue under existing
safety rules until an explicit, verified migration. Retain legacy source and
backup until an independently verified transfer and storage/ownership switch
is durably committed. Sources confirmed deleted with verified R2 may be
restored to an admitted fresh generation; missing/unverified data is a
recovery blocker, not an empty initialization. A downgrade preserves active
work and holds all old physical references/reservations until verified
settlement; new alias admissions must not pretend excess handles are one.
Upgrades do not reinterpret old personal roots as independently isolated
project VMs; migrate through exact lease/storage ownership and policy.

Provider/storage prerequisites: Boxd's existing SDK 0.2.14 supports standalone
volumes; the generic Vercel-era drive helper does not implement them. Current
public provider docs describe separate absolute delete-after controls, which
are not exposed by this pinned SDK. Verify detached disk survival, exact
provider scope/placement and billing, and any timer API before enablement.
Limit durable storage bytes/count, independent of execution VM limits;
archive/retention policy must preserve data and not silently truncate an
oversized project.

## Acceptance before cohort

- A -> B -> A on one account returns the same exact admitted VM ID while
  restoring each distinct project root (including uncommitted/hidden/binary
  bytes), preserving privacy across project commands/files/editor/preview.
- Different accounts and any isolated review receive no sibling mounts,
  credentials or public private-project paths. Parallel admission cannot
  allocate more than one physical VM on Free/Sprint; Builder/Scale existing
  counts and project limits remain unchanged.
- Last legit active job ends: no premature retirement of another project or
  detached worker; recover from failed/cancelled/restarted workers and lost
  acknowledgements, retain unknown outcomes; actual provider deletion clears
  the exact account lease without duplicate billing or deletion of the
  hosting VM. Confirm real R2 readback and restore through a replacement VM.
- Test capacity, lease/receipt races, old-release fencing, downgrade/upgrade,
  user cancellation, stale aliases, wrong ownership, mount failure, storage
  budget, physical metering deduplication, and safe rollback on disposable
  isolated canaries before shipping cross-project reuse or automatic delete.
