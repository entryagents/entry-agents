# Owner-enrolled Entry release controller (source candidate)

Unlike the original subprocess hook transport, this controller instantiates the
version-2 Adapter directly inside the trusted operator process holding the
existing canonical `/etc/entry-release/promoter.lock`. It has actual bounded
systemd effects, owner-bound persistent maintenance flags, role-fence and paired
backup interfaces, real PostgreSQL observations and public/origin verification.
It is **not installed or activated**. Only install reviewed exact source using
the existing owner administrator route. Do not use a candidate checkout, expose
a controller endpoint to the application account, or replace the existing
launcher before successful real-host conformance.

## Immutable operator source and protected configuration

Install the reviewed immutable operator bundle (all Python dependencies from
this directory, including database evidence, writer fence, paired backup, candidate permissions, candidate wrapper and
migration capsule) outside the release/application tree. Use the bundle's
root-only trusted launcher with clean Python environment and no user-controlled
imports. The operator reads only fixed root-enrolled configuration and invokes
fixed actions. No service effect occurs on import.

The existing protected intent is
`/etc/entry-release-v2/intent.json` and the durable journal directory is
`/var/lib/entry-release-v2` (root-only). Plans live in root-only directory
`/etc/entry-release-v2/plans`, one private JSON file named by validated attempt
ID. The generation is the SHA-256 digest of the canonical complete owner plan,
not a caller-supplied string. Never edit a plan during an enrolled attempt.

Exact plan keys (`<...>` below are documentation placeholders, never valid
enrollment values):

```json
{
  "contract_version": 2,
  "intent": {"attempt":"<unique attempt>","previous":"<full SHA>","target":"<full SHA>","artifact":"<verified archive SHA256>"},
  "port": 3005,
  "predecessor_unit_sha256":"<actual enrolled unit digest>",
  "candidate_unit_sha256":"<actual enrolled unit digest>",
  "predecessor_wrapper_sha256":"<exact reviewed old wrapper digest>",
  "candidate_wrapper_sha256":"<exact generated reviewed new wrapper digest>",
  "candidate_hosting_sha256":"<exact protected hosting.json digest>",
  "ingress_config_sha256":"<exact protected shared ingress.json digest>",
  "migration_unit_sha256":"<fixed rendered migration unit digest>",
  "migration_manifest_sha256":"<verified capsule manifest digest>",
  "candidate_tree_sha256":"<independently verified extraction tree digest>",
  "previous_tree_sha256":"<independently verified previous tree digest>",
  "nginx_config_sha256":"<independently reviewed and loaded nginx -T stdout digest>",
  "backup_unit_sha256":"<owner paired backup service unit digest>",
  "retained":[{"sha":"<verified retained full SHA>","port":3004,"unit_sha256":"<actual enrolled unit digest>","tree_sha256":"<independently verified installed tree digest>","wrapper_sha256":"<exact reviewed wrapper digest>"}],
  "publishers":{
    "entry-daily-cron.timer":{"sha256":"<unit digest>","restart":true},
    "entry-daily-cron.service":{"sha256":"<unit digest>","restart":false},
    "entry-ingress-cleanup.timer":{"sha256":"<unit digest>","restart":true},
    "entry-ingress-cleanup.service":{"sha256":"<unit digest>","restart":false},
    "entry-release-broker.service":{"sha256":"<unit digest>","restart":true},
    "entry-release-promoter.timer":{"sha256":"<unit digest>","restart":false},
    "entry-release-promoter.service":{"sha256":"<unit digest>","restart":false},
    "entry-build-worker.service":{"sha256":"<unit digest>","restart":false},
    "entry-app.service":{"sha256":"<unit digest>","restart":false}
  },
  "other_units":{"<every independently reviewed remaining installed/loaded Entry unit>":{"sha256":"<unit digest>","mode":"observer or inactive"}},
  "required_checks":["Workflow unit tests (bun)","lint-and-typecheck"]
}
```

The exact required-check set must first be independently confirmed from the
repository's current branch policy; the sample is the names observed in the
recent PR CI, not permission to ignore other required checks. Public GitHub read
failures and partial/ambiguous check sets refuse deployment. The owner must
compare tree digests against independent exact artifact extraction, not simply
hash the unknown installed tree and call it trusted. The controller recomputes
bounded canonical path/type/mode/content digests and rejects writable or
escaping trees. Flags are root-owned under `/var/lib/entry-release-flags`
(directory and ancestors non-writable by application/nginx, readable/traversable
so nginx can stat the flag). Use a dedicated persistent directory, not /run.
The root-only intent and plan contain identities and digests, not credentials.

## Enroll actual host controls before the real read-only check

- Exact current and retained web units and every historical inactive writer
  must have the normal systemd start condition
  `ConditionPathExists=!/var/lib/entry-release-flags/legacy-<attempt>.closed`
  in the reviewed unit's [Unit] section. Use actual owner administrative
  configuration, then the normal daemon reload and readback. No caller-supplied
  unit names, template substitution or drop-in override is accepted at runtime.
  Conditions make the old-generation stop persistent across crash/reboot; they
  do not stop a running service. The controller verifies units and stops them
  separately. Do not fabricate historical release markers: exact independent
  immutable tree verification is mandatory.
- The fixed publisher units are similarly enrolled with
  `ConditionPathExists=!/var/lib/entry-release-flags/publishers.closed`.
  Review actual active timer/service identities and their source before
  registering restart policy. Stop only the exact reviewed set. A one-shot
  publisher already running is not interrupted automatically; it refuses this
  attempt. Historical failed units can be enrolled inactive only after actual
  disabled/PID0/no-job/empty cgroup evidence and reviewed persistent fence.
- The manager inventory must exactly match all installed and loaded Entry units.
  An ancillary `observer` designation is an owner-reviewed **actual capability
  boundary**, not a way to label unknown publishers safe. Review the active
  Workflow probe, hostcheck, cloudflared and backup services independently;
  anything capable of admission must be fenced instead. The controller scans
  application UID cgroups and independently checks database-level writers.
- Enroll the exact nginx map and admission snippet as source constants
  PROBE_MAP and ADMISSION_SNIPPET in the fixed paths defined by the module.
  Include the snippet at server scope for every real Entry application vhost,
  including the local ingress at 127.0.0.1:8080 and apex/www aliases. Review
  the entire loaded config: only exact GET / and GET /api/health remain
  accessible under maintenance; all other methods/paths return 503 before
  proxying. Standard nginx configuration test/reload and actual worker
  generation verification are owner enrollment requirements. The controller
  compares the full config dump digest and fixed snippet bytes, and probes
  multiple public plus actual local origin routes when the flag is present.
  Those read-only probes supplement, never replace, owner review of every
  ingress and direct producer.
- Enroll distinct legacy and candidate writer roles in both actual stores,
  independent maintenance/migration/observer/backup roles, exact DB identities,
  and verified actual runtime file/launcher bindings. The role fence requires
  actual database admission restrictions and zero writer sessions, not merely
  a zero workload snapshot. Existing shared owner credentials are not an
  acceptable automatic enrollment; do not indiscriminately disable Neon Auth
  or unrelated decision-runtime roles. Preserve Workflow DB encryption keys
  and queued prompts exactly. See writer-fence and DB evidence schemas.
- Install a fixed dedicated migration-only capsule and static migration
  oneshot as specified in the existing supervisor README, with the separately
  authenticated direct application DB role. Install the real fixed static
  `entry-release-backup.service` invoking the reviewed `paired_backup.py`
  through the immutable owner bundle; separately enroll the restore UID,
  private tmpfs, public backup recipient, verification/signing trust root,
  independent protected service config, storage, and actual restore policy.
  The receipt verifier never creates or substitutes its own evidence. An
  unverified, stale, mismatched or incomplete backup refuses migration.
- Install the exact target app service inactive with reviewed runtime file
  identity and pinned Node/Next entrypoint. Its candidate credentials must
  be separate from legacy writer credentials, and app config must preserve
  existing external provider, ingress, queue and encryption settings.
  The candidate unit must have exactly the registered pinned Node ExecStart
  with `/opt/entry-app/service/start-<short SHA>.mjs`; wrapper bytes must be
  independently reviewed and hashed. It must reference distinct protected
  `/etc/entry-release-v2/runtime/<full SHA>/app-runtime.json` and `workflow.env`
  and exact target SHA, not the existing shared legacy app runtime files.
  Generate the exact reviewed source with the immutable bundle's
  `candidate_wrapper.py --sha <full SHA> --port 3005` (output is launcher
  code only, no values). The owner installs those exact bytes at the fixed
  root-owned `/opt/entry-app/service/start-<short SHA>.mjs` path. Generate
  protected `hosting.json` under the candidate runtime directory with
  exactly the existing registered `ENTRY_HOSTING_BOXD_MACHINE_ID` and
  `ENTRY_BOXD_BILLING_ORG_ID`. Bind its digest and the existing shared
  `/etc/entry-app/ingress.json` digest in the root plan. Candidate source
  reads only the dedicated ingress DB connection/scope key, never legacy
  Turnstile widget values. It passes an explicit clean child environment,
  retains the exact existing Workflow encryption keys, and validates the
  sealed candidate's own startup and ingress configuration before starting
  pinned Node/Next. Keep runtime directories root:entryapp 0750/files 0640
  and root-only configuration files 0600. Parent directories must be root
  owned and traversable to entryapp (e.g. root:root0711), never group/world
  writable. The root-private plans directory stays 0700.

  Candidate and migration unit names/digests bind full build identity; never
  weaken existing app tree permissions to make the dedicated migration
  executor read it.

## Narrow candidate permissions and readiness (0119 successor)

The first 0119 release introduces only
`public.chat_queue_materialization_bindings`; the exact current source uses
SELECT and INSERT for that relation, with lifetime deletion performed by its
existing foreign-key cascade. Do not add UPDATE, DELETE, TRUNCATE, sequence,
schema-wide or default-privilege grants to this new table. The owner separately
enrolls `/etc/entry-release-v2/candidate-0119-grant.json` (root-only) with:

```json
{
  "contract_version":1,
  "intent":{"attempt":"<attempt>","previous":"<full SHA>","target":"<full SHA>","artifact":"<archive SHA256>"},
  "generation":"<exact immutable controller generation>",
  "database":{"name":"<actual application database>","oid":0},
  "database_owner":{"name":"<owner role>","oid":0},
  "candidate":{"name":"<distinct candidate login>","oid":0},
  "table_owner":{"name":"<actual trusted migration/table owner>","oid":0}
}
```

OID zero is a documentation placeholder and is refused. Configure the fixed
root-only libpq service file `candidate-0119-grant-services.conf` with
service `candidate_0119_grant` using the actual table-owner identity. This
must be an independently authorized trusted maintenance identity in the
registered database fence, not an application login. Its preflight requires
the exact registered pre-0119 schema and missing relation; after migration
the controller independently verifies the journal hash and exact relation
catalog digest, direct grantor, effective privileges and candidate role.
The only permitted mutation is one atomic owner-table grant of SELECT, INSERT;
broader inherited/default/explicit privileges are refused, not revoked
automatically. The grant is a sub-effect of the pending candidate-start phase,
before candidate CONNECT opens. A failed/uncertain phase is not replayed or
auto-recovered. The actual current shared application roles do not satisfy
this separation.

The updated readiness observation additionally requires the actual candidate
World login role to have an idle loopback PostgreSQL Graphile notification
listener using the exact pinned World 5.9.0/Graphile worker LISTEN statement,
while the exact immutable candidate service is serving locally. It is an
aggregate-only query, not a synthetic job dispatch or proof of all Workflow
features. The normal public/origin release identity and DB/schema checks still
apply before reopening admission.

## Operation and recovery

The owner can run the reviewed bundle's controller `check` under the canonical
lock to verify first enrollment before deployment. This command performs real
read-only preflight (GitHub, tree seals, unit identities, nginx, DB role and
schema, capsule access), not a marker-only ready check; it performs no
production mutation. The current installation lacks the necessary enrollment,
so a failed check is expected until the root has independently provisioned
all legitimate dependencies.

Only after successful actual enrollment use the owner's fixed controller
`deploy` action. The existing supervisor records pending before every effect,
never retries an unknown side effect, and independently observes each result.
New code is not executed until legacy writer exclusion and verified paired
backup and bounded migration. Candidate-role admission happens immediately
before the exact checked target service starts; old roles/fences remain closed.

Recovering before candidate start is allowed only under exact previous artifact
identity and known compatible schema, and restores only the previously enrolled
writer set. Partial pre-stop maintenance flags are handled without restarting
already healthy old services. Ambiguous migration or any candidate start
attempt requires independent owner reconciliation, not automatic recovery.
No down migration or blind restore is provided. Stop and report an unknown or
unverified state; do not rewrite journal, fake receipt, re-label root config,
clear fences for unrelated attempts, or invoke the component unit scripts as
a substitute for supervisor authority.

## Local tests

`python3 -B -m unittest -v test_owner_host_controller.py` exercises strict plan
shape, generation identity, canonical lock, exact systemd command scope,
inventory refusal, ordering of local writer stop/DB fence and phase-aware
recovery. They do not invoke production services, use secrets, access the
Internet, create backups or prove Boxd/nginx/systemd/Neon conformance.

## First adoption of the existing owner-bound runtime

A first-adoption plan adds the optional `adoption_sha256` field (the exact SHA256
of the root-enrolled `first-adoption/<attempt>/enrollment.json`). Ordinary
plans omit it. First adoption is not a way to bypass the normal writer fence:
old owner-bound releases cannot be treated as restricted legacy writers. The
normal deploy command refuses until a separate, actual authenticated adoption
has completed its stop-writer phase. The controller does not reset provider
credentials, assign role passwords, enable roles, or rewrite runtime files.

The private `first-adoption/<attempt>/` enrollment directory under
`/etc/entry-release-v2` must contain the root-private exact runtime snapshots
`original-app-runtime.json`, `original-workflow.env`, `recovery-app-runtime.json`,
`recovery-workflow.env`, `legacy-app-runtime.json`, and `legacy-workflow.env`.
The enrollment JSON contains exactly `contract_version: 1`, `intent` (the exact
plan intent), `original_app_sha256`, `original_world_sha256`,
`recovery_app_sha256`, `recovery_world_sha256`, `legacy_app_sha256`,
`legacy_world_sha256`, and `consumer_verifier_sha256`. No password or connection
string is recorded in the plan, journal or report. Existing owner aliases and
Workflow encryption settings are authenticated against the actual old service
runtime. The planned replacement passwords must differ; non-database settings
and database endpoints must remain unchanged. Intended newly restricted runtime
passwords must match the actual verified dormant-password enrollment, not just
a matching DSN role label; the actual installed files are checked again later.
Both legacy and candidate runtimes must preserve the original Workflow encryption
keys, queue prefix, all other non-database Workflow settings, and database
endpoints. The explicitly reviewed raw candidate application-setting change
allowlist is empty; separately enrolled wrapper/ingress overrides handle release
identity and rate protection without modifying raw settings. Any future intentional
raw app setting difference requires separate review of this source policy.

Before stopping production, the controller also requires an independent owner
control-plane verifier's signed, fresh `consumers-before.json` and
`consumers-before.sig`. The root-enrolled public key is the protected
`first-adoption/consumer-verifier.pub`; the controller never holds its signer
key. A distinct external verifier must authenticate actual live consumer
configuration or disabled state and durable maintenance scope. At minimum the
inventory covers desktop-backend, neon-auth, gateway-decision-runtime,
workflow-probe, workflow-backup and vercel-old-deploy. Active database consumers
must already use distinct trusted catalog roles, not the rotating owner or the
new Entry writer roles. Merely listing a role, claiming no clients, or giving an
unsigned operator assertion does not establish independent external proof. The
receipt schema is defined precisely in `adoption_consumers.py`; generation,
intent, phase and consumer scope are checked, with actual read-only catalog role
and CONNECT observations. A matching fresh signed `consumers-after` receipt is
needed after the separately authorized provider change. If the actual inventory,
trusted verifier or real role enrollment is missing, no outage is authorized by
this source.

Run the installed trusted launcher command `prepare-adoption` only after the
actual dormant roles, candidate runtime, owner recovery snapshot, authenticated
external consumer inventory and all normal host preflight evidence are enrolled.
It uses the canonical release lock and separate durable adoption journal; it
records the original observed state before closing admission, stopping exact
publisher/predecessor/retained units and checking final writer exclusion. The
normal deploy command still refuses until the owner administrator independently
completes the authorized credential transition and installs the pre-bound files.
The controller then verifies that previous owner credentials actually fail
password authentication (not merely a network error), new owner credentials
prove the same catalog identities, restricted roles have the exact approved
privilege/CONNECT shapes, and external consumers remain unaffected. Only then
can the ordinary backup, migration and candidate-start state machine proceed.
An incomplete adoption journal or ambiguous provider transition is fail-closed.

`recover-adoption` is an early rollback only, before the normal deploy attempt
and while every original protected runtime, owner credential, prior role catalog
scope and verified dormant enrollment are unchanged. It restores only actual
previously active units, checks exact prior service/ingress observations, then
reopens admission. It cannot infer recovery from a password change or empty
process list. Once the provider transition or ordinary deployment has begun,
operator-led recovery requires independent exact evidence; no automatic restart
of an owner-bound or now-restricted legacy service is permitted.
