# Boxd production hosting migration (draft, not enabled)

Baseline: `72d121ba319e185ca1e0d7deace61a7eb5ced2cd`, 2026-12-28.
Objective: restore Entry on a single affordable always-on production host without
rewriting its agent engine, losing durable runs, double-charging or exposing
customer workspaces. This is a proposal, **not a deployed migration**.

## Decision

Use a dedicated Boxd Linux machine, provisioned 1 vCPU / 4 GiB initially,
running one pinned Next.js application and one in-process Workflow worker pool.
Retain existing Neon application database unchanged, R2 workspace/archive storage,
Cloudflare Gateway, Bachs and existing integrations. Per founder decision,
run a **separate self-host PostgreSQL instance for Workflow on this same Boxd
host initially**, listening only at 127.0.0.1:5432, with its own PGDATA, role,
database, service, and dedicated private URL. Do not use Neon for Workflow
storage or bootstrap. Co-location saves a second host but shares its failure
domain; the R2 encrypted base backup + continuous WAL archive must survive
total loss of the machine. Do not make the application
machine a tenant sandbox or run tenant commands on it. The existing tenant
`packages/sandbox/boxd/connect.ts` lifecycle is deliberately different:
`isolated: true`, restart policy never, plan-specific auto-suspend/hibernate.
Give the host a separate service identity, credentials, network, and exclusion
from every sandbox admission/cleanup/delete query. Never allow user sandboxes to
reach the host's private services or inherit its secrets.

Preferred ingress: a **named Cloudflare Tunnel** to a reverse proxy on the Boxd
host; verify Boxd egress TCP/UDP 7844 and the provider's ability to disable or
deny direct public Boxd access. A verified Boxd custom domain with TLS and an
origin restriction is an alternative. No direct public Next.js port. Do not use
a temporary quick tunnel in production. Cloudflare documents public application
routing without a paid Access plan; verify any additional features/usage on the
actual account before provisioning.

## Budget and measurement

Boxd charges actual active CPU, resident RAM and written disk each second
(not reserved size), in EUR before taxes. For 720 hours:

```
EUR = 720 * (0.039 * mean_active_vcpu +
             0.012 * mean_resident_GiB +
             0.00008 * mean_written_disk_GiB)
```

| Average active vCPU | Resident RAM | Written disk | Estimate / 30 days |
| --- | --- | --- | --- |
| 0.10 | 1 GiB | 10 GiB | €12.02 |
| 0.10 | 1.5 GiB | 10 GiB | €16.34 |
| 0.10 | 2 GiB | 10 GiB | €20.66 |
| 0.25 | 2 GiB | 10 GiB | €24.88 |
| 0.10 | 4 GiB | 10 GiB | €37.94 |
| 1.00 | 4 GiB | 100 GiB | €68.40 |

A 24-hour 1-vCPU / 4-GiB / 100-GiB maximum-resource scenario is €2.28.
These are estimates of the new *host only*. Gateway, tenant machines, database,
storage, backups, any bandwidth fees, VAT/FX and other services are additional.
Memory and disk estimates now cover Next + worker + local PostgreSQL + backup
and tunnel processes, not just Node. No proof yet that all will fit even the
2-GiB average goal. Start the local PG instance with shared_buffers=128MiB,
work_mem=4MiB, maintenance_work_mem=64MiB, max_connections=30 (verify actual
peak connections before tuning); keep fsync, full_page_writes and
synchronous_commit enabled. Worker concurrency 2/pool 4, plus LISTEN sessions.
Node initial max old-space 1536MiB subject to measured pressure; cap backup
parallelism at 1 and schedule base backup off peak. Track provider resident
memory, PG shared memory carefully without double-counting RSS, WAL growth,
disk and R2 operations. Scale only on measured saturation, not guesswork. The existing Boxd
organization may already have other usage; check its balance and confirm whether
auto-top-up is disabled (default replenishment €20). No card/payment changes
or paid VM creation without authorization.

Start with one worker process; actual tested worker concurrency 2 and PG pool 4,
not stock concurrency 50. Measure p50/p95 request/first-chunk latency, RAM RSS and
provider resident usage, event-loop lag, Node heap/GC, active CPU, written disk,
workflow queue age and Neon connections against real traffic. Log rotate and
serve immutable static assets via CDN, not authenticated pages or SSE. Avoid
compiling in production; build once in CI, use verified artifacts and bounded old
build retention. Keep 24h uptime through a systemd service (non-root, restart on
failure, readiness check and bounded termination). Disable host auto-suspend,
auto-hibernate and auto-delete: Boxd idle decisions track network traffic, not
CPU or local cron. Background job correctness outweighs any hibernate savings.

## Phase 0: compatibility already demonstrated

Standalone synthetic production Next build used Next 16.4.6, Node 24,
`workflow@5.13.2` + `@workflow/world-postgres@5.9.0`. Both core and PostgreSQL
World depend on `@workflow/world@5.5.3`. Real PostgreSQL 17.12 on loopback,
39 migrations; 20 compiled steps / 1 synthetic workflow. Node instrumentation
started the worker; a durable first step wrote a stream chunk, the reader
disconnected, host was killed during a durable sleep, same deployment restarted.
Reconnect cursor 1 delivered the second chunk exactly, replay cursor 0 returned
both chunks once, final run completed, two completed step rows and distinct PIDs.
Reproducible standalone archive includes exact lock, source and actual logs.

An additional exact-baseline clean build attempt compiled 108 Entry steps / six
workflows in 4.5 seconds. The webpack application build did not finish:
existing `apps/web/app/layout.tsx` requests three Google-hosted fonts, DNS
returned EAI_AGAIN for fonts.googleapis.com, and the 150-second local budget
expired. No production secrets or database connection supplied, no migrations.
This is not a verified full-app build. Next action: make reproducible fonts
available to clean CI by using reviewed, pinned, licensed local font assets or
permitted build-time downloads, then rerun a clean build and artifact start
with synthetic DB and mocked external calls. Do not claim production readiness
from the compiler-only result.

This proves compatibility for a small fixture. It does **not** establish full
Entry workflow compatibility, mid-effect exactly-once semantics, real Boxd
performance, auth, payment isolation, or migration of existing Vercel runs.

## Phase 1: reproducible build and release boundary

- Root pins Node 24 and pnpm 11.5.1. `apps/web/package.json` currently defines
  `build = pnpm db:migrate:apply && next build`. The preview guard in
  `apps/web/lib/db/migration-environment-policy.ts` depends on Vercel env.
  Do not spoof Vercel env off-platform to bypass migrations.
- Add explicit scripts for application compilation (no migrations), separate
  release-only app migrations, and Workflow World bootstrap. Keep Vercel
  workflow unchanged until cutover. Build command for the Boxd artifact:
  `pnpm --dir apps/web exec next build --webpack` (tested synthetic compiler).
  Build in clean CI with no production DB, model, Boxd, payment or R2 credentials.
  Fail build if any required runtime secrets are requested during build; fix
  that route to be dynamic rather than temporarily connecting to production.
- Add exact `@workflow/world-postgres@5.9.0` dependency to web and regenerate
  pnpm lock; inspect dependency diff, including same pinned world protocol.
  Verify extracted artifact retains package migrations (or pass explicit
  migrations directory as documented). Package all pnpm workspace runtime
  dependencies. If using Next standalone output, explicitly configure monorepo
  output tracing root and copy `.next/static`, public assets and Workflow
  migration/assets; test the packaged artifact, not just a developer checkout.
- Apply app migration and World bootstrap once as a separately authorized
  release operation against verified databases, on least-privilege roles.
  Re-run idempotent bootstrap on World upgrades, with previous-worker
  compatibility review. Add no production DB mutation during the draft.
- Use a distinct direct loopback URL for Workflow schemas and Graphile
  Worker in the local PostgreSQL instance. Transaction pooling can break
  LISTEN/NOTIFY while successful-looking workflows still complete without
  live chunks. Leave Entry's existing Neon `POSTGRES_URL` unchanged. Bootstrap
  only against the local Workflow URL, never via DATABASE_URL fallback.
  Explicit config validates separate endpoints. Database instance locality is
  deliberate for current cost; do not expose 5432 publicly. Measure both
  local PG and Neon connection/load before increasing concurrency.

### Proposed runtime config (not applied here)

At production launch only, inject:

```dotenv
ENTRY_WORKFLOW_BACKEND=postgres
WORKFLOW_TARGET_WORLD=@workflow/world-postgres
WORKFLOW_POSTGRES_URL=<separate-password-protected-127.0.0.1-explicit-port-PG-URL-no-query>
WORKFLOW_POSTGRES_JOB_PREFIX=entry_production_
WORKFLOW_POSTGRES_DEPLOYMENT_ID=<immutable-release-git-sha>
WORKFLOW_POSTGRES_WORKER_CONCURRENCY=2
WORKFLOW_POSTGRES_MAX_POOL_SIZE=4
WORKFLOW_LOCAL_BASE_URL=http://127.0.0.1:3000
PORT=3000
# Runtime secret; keep key list unshared and out of build logs.
WORKFLOW_POSTGRES_ENCRYPTION_KEYS=<key-list>
```

Opt-in code foundation in a draft commit is now proven with exact pinned
standalone test (actual encrypted-world settings, durable sleep, restarted
process, cursor1 and replay0). Node instrumentation registers existing lifecycle
hooks once, awaits registration Promise and starts a worker only after validating
explicit backend, or refusing unexpected PostgreSQL target / undeclared
non-Vercel production backend. Validation happens before Workflow API import
on that runtime path. Ordinary Vercel requires its real deployment ID; stale
Vercel deployment IDs are rejected in explicit PostgreSQL mode. Missing/invalid
configuration fails closed, including absent effective encryption key, same
database endpoint, non-loopback URL, connection parameter overrides, wrong
World, skip workers or Vercel mode. Workflow URL has an explicit loopback port
and no query parameters; application URL accepts only normal Neon sslmode
and channel_binding query keys in self-host mode. Concurrency/pool required,
bounded at 4/10; initial operational values are 2/4.
The helper uses a startup Promise to coalesce concurrent registrations and
does not swallow errors; readiness/process management must refuse service
after startup failure. The exact-helper fixture showed Next can print Ready
and leave the socket listening after instrumentation failure while both
health and start routes return HTTP 500. Require a functional private readiness
probe, not TCP readiness or startup log. Ordinary Vercel path does not load
the helper or World.
Do not set activation vars or NEXT_PHASE at runtime/build. Next internally skips instrumentation during production build; standalone Next built without activation variables, runtime
receives explicit backend and inputs only on start. Canonical auth origin
separate draft narrows hosts to HTTPS BETTER_AUTH_URL and rejects invalid
configuration only in explicit self-host production.

Each build uses distinct deployment ID and direct local worker port; drain old
workers before replacing, or stage a second worker/app process only if memory
and cost budget verified. Old in-flight deployments must remain pinned to
code. No mid-effect exactly-once claim: provider receipts/effect fencing remain
mandatory. A workflow DB restore must start without live admissions/worker
consumption until cross-store effects are reconciled.

### PostgreSQL durability / encrypted R2 backup

Initial placement on same 1-vCPU/4-GiB host is not HA. Dedicated systemd PG
service under a separate OS account and PGDATA outside app release directory.
Listen only 127.0.0.1, SCRAM auth and local role owning required workflow /
graphile_worker schemas; no app Neon credentials in postgres config. Limit
backup/maintenance concurrency, preserve fsync and WAL, never delete local
pg_wal manually or treat filesystem copy/snapshot as online backup.

Use reviewed/pinned pgBackRest version with S3-compatible R2 repository in a
**dedicated non-public bucket**, not user workspace archive bucket. Configure
client-side repository encryption (`repo1-cipher-type=aes-256-cbc`), separately
injected backup passphrase (not same as Workflow encryption key list); scope
R2 token to backup bucket, no broad workspace access, TLS verification enabled,
endpoint account-specific, region auto/path-style if required by tested
client. Store decryption keys and versioned PostgreSQL configuration separately
from machine/disk backups with restricted recovery access. Test pgBackRest
R2 S3 operation compatibility before production; no assumption every S3
feature behaves identically.

Proposed schedule: weekly physical full backup + nightly differential, at
least two successful full chains, continuous WAL archiving with
`archive_mode=on`, archive_command calling pgBackRest archive-push.
`archive_timeout=60s` bounds WAL switching when activity exists; actual
RPO depends on successful remote upload and verified archive lag, not this
setting alone. Keep backups/WAL chain consistent under pgBackRest retention,
do not apply independent bucket TTL that can delete needed WAL. Start with
single backup worker, compression benchmark, measure R2 storage and operation
cost. Monitor last successful archived WAL, archive failure count/age,
disk free and queue lag. A prolonged R2 failure can fill disk: alert early,
stop new admissions before critical threshold and recover verified chain;
never pretend an upload succeeded.

Before production perform disposable restore drill: create synthetic workflow
run, complete step and stream chunk, record known restore point, collect
base+WAL, destroy only test cluster, restore to **different** loopback port,
validate decrypted run/stream and point-in-time state and time recovery.
Verify no key material in logs; test on restored clone with no paid credentials.
Test wrong/missing key fails, interrupted WAL uploads retain WAL/retry, expired
backups maintain restore chain. No worker starts against restored production
snapshot until Neon/app billing and provider-side effects reconcile from
latest actual records: independent DB backups are not an atomic cross-store
snapshot. Set RPO/RTO targets only after measured drill (aspirational RPO ≤5m
while healthy, RTO ≤60m). This backup design is not implemented or tested
against R2 yet.

## Phase 2: security and platform replacement

1. Next binds only loopback:3000. Tunnel targets local reverse proxy:8080. No
   public Boxd default route/port/proxy may expose 3000 or bypass 8080. Verify
   direct-origin, raw port and named/custom hostname access. Restrict public
   ingress to allowed host, normalize/validate URI and deny all
   `/.well-known/workflow/` routes. Exact source has no `createWebhook()` call
   (only internal `getHookByToken`), so no public Workflow route currently needed.
   If future public Workflow token webhook is added, narrowly allow only that
   authenticated token endpoint; never allow `/v1/flow`. World worker posts flow
   directly to 127.0.0.1:3000, not through public ingress. Official World queue
   route lacks auth; a public route can replay or forge invokes.
2. Reverse proxy conceptual policy (validate actual configuration, not copy blind):
   deny workflow prefix and ambiguous encoded paths, enforce allowed Host, strip
   untrusted forwarding/geo headers, disable SSE buffering, use HTTP/1.1 where
   needed, preserve normal cookies and auth headers, never CDN-cache private
   content. Confirm live SSE first chunk, reconnect cursor and heartbeats through
   the actual Cloudflare/Boxd path. Reject forged dispatch attempts without
   changing workflow state. Protect admin/observability separately; do not
   publish raw DB or Workflow UI.
3. `apps/web/lib/botid.ts` invokes Vercel BotID in production.
   `apps/web/next.config.ts` wraps withBotId; client instrumentation protects
   chat, title, PR, commit, sandbox, session, transcription/TTS. All eleven
   server gate method/path pairs must be tested. In particular, DELETE
   /api/sandbox and POST /api/sandbox/extend lack current corresponding
   client instrumentation. The dormant chat-auto-commit.ts self-fetch to
   protected generate-pr (not active in current call path) would require a
   direct authenticated server helper before reuse, not a generic bypass.
   Replace using a
   deployment-aware verifier, **not a NODE_ENV bypass**. Boxd mode requires a
   verified configured Cloudflare Turnstile or equivalent challenge; server-side
   Siteverify with hostname/action, single-use tokens, fail-closed absent or
   invalid credentials. Token verification precedes charge/dispatch. Add
   signed internal authentication for legitimate non-browser callers and
   separate signed webhook verification, never plain client headers. Keep
   normal account/ownership, rate and credit limits; avoid forcing paid user
   to restart work on slow/reconnecting network. Tests challenge failures,
   duplicate/expired tokens, server outage, forged origin, valid actions,
   all actual client callsites, desktop compatibility (legacy desktop last)
   and no side effect on refusal. Production remains blocked until passed.
4. `apps/web/lib/auth/host-config.ts` uses BETTER_AUTH_URL and
   NEXT_PUBLIC_SITE_URL, but canonical allowed-host shortcut gated by
   VERCEL_ENV=production. Self-host prod needs explicit canonical single host
   mode; preserve signing secret and session scopes, test registered Google,
   GitHub, Vercel OAuth callback URLs, GitHub App webhooks, redirects and
   cookies. Vercel social provider and customer deployment tools still useful,
   don't remove them merely because Entry changes host.
5. Existing `x-vercel-ip-country` lookup in pricing/landing, billing/me,
   plans and checkout must move to a canonical trusted geo accessor:
   actual Cloudflare ingress must own/overwrite forwarded headers. Reject
   direct requests with fabricated CF country, keep explicit currency selection,
   actual provider price/currency validation and NGN UX. Metrics route already
   falls back from VERCEL_OIDC_TOKEN to GATEWAY_METRICS_BEARER_KEY; use scoped
   static key only if configured. Analytics must degrade safely off-platform.
6. `apps/web/vercel.json` defines two cron paths: 08:00 UTC
   `/api/cron/telegram-alerts` actually exists and repairs archived sessions,
   overdue automation scheduler, deferred PR reviews, expired snapshots/R2
   superseded autosaves, model alerts. Keep this as one authenticated local
   systemd timer (same CRON_SECRET, singleton execution, explicit UTC).
   04:00 `/api/cron/drive-cleanup` has **no route in exact baseline**. Do
   not reproduce dead cron or invent destructive cleanup. Reconcile intended
   cleanup before removing stale config. Never run old/new scheduler or cron
   against shared data simultaneously.

## Phase 3: canary acceptance and old Vercel data

No assumption that old Vercel World run IDs can be loaded by PostgreSQL World.
Both store different queues/histories. Current old Vercel paused deployment
cannot necessarily resume or report those histories. Entry's own DB contains
references including `chats.active_stream_id`, `users.active_billing_run_id`,
automation scheduler run IDs, workspace provision/lifecycle IDs and review run
metadata. Preserve all of them as evidence, and tag new runs with backend/
deployment identity before new admission. Old/unknown runs are not absent or
safe to replay just because another World returns not found. Implement old-backend
routing and verified terminal reconciliation (or quarantine/explicit recovery
when access is absent). Do not free billing/sandbox claims, adopt VM identities,
run tools, restart scheduler or delete backups from generic missing run status.
A new user turn may use new backend only after previous run's effect state
and entitlement are reconciled. Don't start two schedulers that can trigger
the same automation.

Local integration gates before any paid canary:
- app clean build, production start, migrations on synthetic Postgres; full
  runtime dependencies packaged; protected ingress tests.
- normal chat and managed PR/automation on same real engine but model/tools/
  billing/GitHub/Boxd/R2 mocked; long multi-step, segment handoff, reconnect,
  explicit Stop and human approval, memory/compaction, background run.
- terminate while sleeping and at effect boundaries; verify durable claim,
  no duplicate paid request, no replay of uncertain tool. Assert cursor replay
  semantics and cannot access another user's stream.
- exact provider test/live payment isolation, no actual charges; verify
  receipt idempotency, legacy period display and one-time pass checkout policy.
- verified R2 snapshot commit/restore/delete policy; no production R2 writes.
- route auth, worker internal dispatch denied externally, signed webhook,
  OAuth callback simulation and real-tier gating, cron singleton.
- old/new deploy ID pin test, old run remains on old code; no cross-world
  replay or unproven cancellation. Production Go/No-go based on these results.

After explicit low-budget authorization, deploy one disposable test host with
synthetic/staging isolated data; no production keys, no public customer
traffic, no native desktop work. Monitor actual Boxd metering, local PostgreSQL and Neon load
for 24h. Check egress terms, region nearest Neon/Gateway, TLS/domain/ingress,
health, process restart, SSE through real edge, 1/2/5 concurrent fixtures
within agreed budget and then hibernate/delete only after verified no data.
Do not assert uptime or SLA until provider confirms. If local app compiles,
canary stage still required; if no budget, stop at local evidence.

## Phase 4: production cutover and rollback

Owner explicitly approves the exact monthly estimate, canary result and
migration window; check credit and disable surprise auto-top-up if authorized.
Back up Neon app and R2 metadata; preserve separate local Workflow instance with encrypted
WAL/base backups and storage and retention policy aligned with Entry's chat persistence. Inventory/
reconcile old runs before turning on new ingress. Keep production host
readiness fail-closed if payment, auth, queue, DB, or dispatch boundaries are
unverified. Release admission in small batches; validate real user reconnect,
existing sessions and non-duplicating provider effects. DNS changes only
after staging evidence, canonical auth callbacks and payment webhook delivery
verified. Preserve previous DNS config, immutable artifacts, schema version
and run routing. Roll back traffic to a known working host if available; if
Vercel remains paused, do not claim rollback to unavailable hosting. Stop new
admissions, retain and drain/quarantine existing new-world runs, restore
compatible build/pinned workers. Never move old run IDs to another World
or replay checkout/provider effects to repair exposure.

## Sources

- Boxd resource rates: https://boxd.sh/pricing
- Boxd persistent SaaS workloads: https://docs.boxd.sh/use-cases/agentic-saas
- Boxd lifecycle and network-idle semantics: https://boxd.sh/blog/coding-agents
- Boxd custom domains: https://boxd.sh/features/domains/
- Boxd bot protection and webhook caveats: https://docs.boxd.sh/guides/bot-protection
- Boxd terms: https://boxd.sh/terms/
- Workflow PG World: https://workflow-sdk.dev/worlds/postgres
- Workflow production guide: https://workflow-sdk.dev/worlds/postgres-production
- Workflow config: https://workflow-sdk.dev/worlds/postgres-configuration
- Cloudflare Tunnel: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/
- Turnstile server validation: https://developers.cloudflare.com/turnstile/get-started/server-side-validation/
- PostgreSQL 17 PITR: https://www.postgresql.org/docs/17/continuous-archiving.html
- pgBackRest encryption and S3 repository config: https://pgbackrest.org/configuration.html
- R2 S3 compatibility: https://developers.cloudflare.com/r2/api/s3/api/


### Synthetic resource baseline, not production capacity

On the isolated Next + real PG restart fixture, Next RSS was approximately
283 MiB idle and 324 MiB after the first active step. Summed PG process RSS
was 140 MiB idle (12 processes) and 162 MiB active (13 processes); shared pages
are counted more than once. This is a small synthetic workflow without Entry's
routes, app data, model calls, sandbox orchestration, reverse proxy or backup
operations. Do not choose 1 GiB solely from these figures. Measure cgroup
resident memory, PSS and peak load on full Entry's production artifact before
any downsize.
