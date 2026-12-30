# Deploy Entry Agents

Run your own Entry instance. The application code is open source; model inference, cloud workspaces, databases and hosting may incur provider costs.

Choose one route:

| Route            | Best for                                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ |
| **A. Vercel**    | Easiest managed deployment, with Vercel's built-in durable Workflow backend.                                             |
| **B. Self-host** | Your own always-on Linux VM or server on a compatible cloud provider, with a separate local PostgreSQL Workflow backend. |

Both use the same Entry agent code and application database schema. Do not mix their Workflow backends. The hosting provider, model gateway and workspace sandbox provider are independent choices.

[Start Vercel setup](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fentryagents%2Fentry-agents&root-directory=apps%2Fweb&project-name=entry-agents&env=POSTGRES_URL,BETTER_AUTH_SECRET&envDescription=Use%20a%20fresh%20isolated%20application%20database%20and%20unique%20authentication%20secret.%20Configure%20the%20remaining%20settings%20in%20the%20deployment%20guide.&envLink=https%3A%2F%2Fgithub.com%2Fentryagents%2Fentry-agents%2Fblob%2Fmain%2Fdocs%2FDEPLOYMENT.md%231-before-you-start-both-routes) · [Self-host setup](#2b-deploy-on-your-linux-host-self-hosted-workflow) · [Copy the AI-agent prompt](#deploy-with-an-ai-agent)

The Vercel link opens project setup and requests the application database URL and authentication secret. It does not provision provider accounts or fill secret values. Configure the remaining settings below.

## 1. Before you start (both routes)

1. Fork [Entry Agents](https://github.com/entryagents/entry-agents) if you want automatic deployments from your own repository. Clone your fork, or clone the public source directly for a local/self-host install.
2. Install Node.js 24 and pnpm 11.5.1. Install Bun 1.3.12 if running the full test suite.
3. Create a fresh PostgreSQL application database (for example, [Neon](https://neon.tech/)). Use a separate database for every production/preview environment.
4. Choose [Entry Gateway](https://github.com/thirdbase1/entry-gateway), the companion model router, or another gateway implementing Entry’s model contract. Set an appropriate provider spend limit. See [gateway options](#model-gateway-options).
5. Obtain your own [Boxd](https://boxd.sh/) workspace credentials and create a private [Cloudflare R2](https://developers.cloudflare.com/r2/) bucket for workspace archives, regardless of where the Entry web server runs. For a production coding workspace, configure both. A text-only instance may omit the workspace provider and archive storage.

For a direct local/self-host clone:

```sh
git clone https://github.com/entryagents/entry-agents.git
cd entry-agents
```

From the repository root (including a fork):

```sh
pnpm install --frozen-lockfile
cp apps/web/.env.example apps/web/.env.local
```

Fill the server-side variables through your host's secret store (or the ignored `.env.local` for development). Never commit or paste live keys into an agent conversation. Set your own public origin and gateway; the example defaults to localhost and deliberately does not point at the hosted service. Optional integrations are commented out. Only uncomment the complete group for a feature you intend to enable.

| Variable names                                                                | What to configure                                                                                                                                                                     |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POSTGRES_URL`                                                                | Application database connection.                                                                                                                                                      |
| `BETTER_AUTH_URL`, `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_APP_URL`              | Same actual public HTTPS origin for all three (localhost in development); the app URL also controls integration, email and automation links.                                          |
| `BETTER_AUTH_SECRET`                                                          | Unique, securely generated auth secret.                                                                                                                                               |
| `GATEWAY_BASE_URL`, `GATEWAY_API_KEY`                                         | Authorized Entry Gateway or compatible gateway API base (including `/v1`) and key.                                                                                                    |
| `BOXD_API_KEY` **or** `BOXD_TOKEN`                                            | Workspace provider credential. `BOXD_BASE_URL` only for the intended explicit endpoint; leave unset for default SDK behavior. The older `BOXD_API_URL` is an alias, not a second URL. |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME` | Your private workspace archive bucket and scoped credentials, with optional `R2_ENDPOINT` override.                                                                                   |

For a Boxd-hosted deployment, explicitly configure `ENTRY_HOSTING_BOXD_MACHINE_ID` to protect the dedicated host from workspace lifecycle operations. For public production, configure Redis (`REDIS_URL` or `KV_URL`) and verify that rate limiting works; without Redis, the application rate limiter can fail open. Keep access restricted until verified.

Generate your own auth secret in a private terminal (for example, `openssl rand -base64 32`) and copy it directly to the secret store. Set up at least one OAuth sign-in provider. Google is an uncomplicated starting point: `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`; register the callback at your origin plus `/api/auth/callback/google`. A standalone GitHub OAuth app uses `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` and `NEXT_PUBLIC_GITHUB_OAUTH_CLIENT_ID`, with callback `/api/auth/callback/github`. Alternatively, configure the Vercel sign-in or GitHub App client described in [the environment example](../apps/web/.env.example). Do not enter client secrets into public variables.

To test locally against your **clean development** database:

```sh
cd apps/web
node --env-file=.env.local lib/db/migrate.ts
cd ../..
pnpm web
```

Open the URL printed by Next.js. Local Workflow development is useful for testing but is not a production durable backend.

### Model gateway options

[Entry Gateway](https://github.com/thirdbase1/entry-gateway) is the companion router for Entry, exposing model discovery, pricing and multiple inference protocols. Use your own authorized gateway endpoint and key. A different gateway can work without modifying Entry if it implements the contract below; adapters may be needed when its API differs.

- **Catalog:** authenticated `GET /v1/models` returning `{"data":[...]}`. Every model needs a stable `id`; provide accurate context/output limits, capabilities, reasoning options, and `cost.input` / `cost.output` in USD per million tokens, plus cache rates where relevant. An ID-only catalog may parse, but it does not establish safe billing or accurate context management.
- **Inference:** support authenticated usage-reporting, streaming and tool calls for advertised language protocols. Entry understands `openai-chat` (`/v1/chat/completions`), `openai-responses` (`/v1/responses`), `anthropic-messages` (`/v1/messages`) and `gemini-generate` (native `/v1beta/models/...`). Advertise `protocols` for each model; a missing declaration triggers the legacy model-ID heuristic, not universal OpenAI compatibility.
- **Verify:** test the catalog, one streamed tool-capable turn, context limits and usage accounting in isolation before allowing paid traffic. Image generation, provider cost metrics and other gateway extensions have separate contracts and are not guaranteed by ordinary Chat Completions compatibility.

OpenAI-compatible inference alone is not full Entry compatibility. Provider pricing, model availability, included free usage and any credit adjustment depend on your configured services and plans; the open-source license does not promise free model inference or zero markup.

## 2A. Deploy to Vercel (managed Workflow)

1. Import your fork in [Vercel](https://vercel.com/new). Select **Next.js**, root directory **`apps/web`**, Node.js **24.x**. Enable access to source files outside the root directory so the pnpm workspace packages are available.
2. Under Environment Variables add the common settings above, plus the desired optional integrations below. Keep **system environment variables enabled**, including Vercel's real deployment ID. Do not set self-host backend settings, fake deployment IDs, or override the Workflow World to PostgreSQL.
3. Use the repository's normal build command, `pnpm build` (from the configured app root). It applies application migrations before compiling the app. For preview, migrations are skipped by default; use the same local migration command from step 1 against its isolated preview database, or enable `ENTRY_ALLOW_PREVIEW_DB_MIGRATIONS=true` only on a verified isolated preview environment. Never point a preview at production.
4. Deploy, add your own domain, then update OAuth callbacks and public origin variables to that domain and redeploy if they changed.

The existing Next.js Workflow integration compiles the managed workflows; no separate self-host Workflow database or worker is needed. Check your Vercel plan and Workflow limits before public launch.

Official references: [Vercel monorepos](https://vercel.com/docs/monorepos), [environment variables](https://vercel.com/docs/environment-variables), [managed Workflows](https://vercel.com/docs/workflows).

## 2B. Deploy on your Linux host (self-hosted Workflow)

Use an always-on Linux VM or server with Node.js, persistent storage, a private local PostgreSQL instance and HTTPS ingress. A VPS on your chosen cloud, a dedicated Boxd machine or a privately operated Linux server can meet these requirements; compatibility must be verified on the target. This path does not require Boxd to host the Entry app. The Boxd sandbox adapter still provisions isolated workspace VMs separately. Never use a customer workspace as the app host; size it against actual build, worker and database load.

1. Install Node.js 24, pnpm and PostgreSQL on the host. Keep the **application database** (`POSTGRES_URL`) separate from a dedicated PostgreSQL **instance** for Workflow. Bind the Workflow database to IPv4 loopback only; use its own password-authenticated role, database and persistent data directory.
2. Inject the common runtime settings from step 1 and these **additional** settings. The literal non-secret choices below are intentional. Keep connection strings and key lists in the private secret store.

| Variable                               | Required setting                                                                                                                                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ENTRY_WORKFLOW_BACKEND`               | `postgres`                                                                                                                                                                                        |
| `WORKFLOW_TARGET_WORLD`                | `@workflow/world-postgres`                                                                                                                                                                        |
| `WORKFLOW_POSTGRES_URL`                | Dedicated password-protected PostgreSQL URL with literal `127.0.0.1`, explicit port, database name, no query parameters.                                                                          |
| `WORKFLOW_POSTGRES_DEPLOYMENT_ID`      | For controller-managed releases, `entry-<exact 40-character commit SHA>`; otherwise an immutable build ID, never a mutable branch.                                                                                                                              |
| `WORKFLOW_POSTGRES_JOB_PREFIX`         | Unique, stable queue prefix for this environment.                                                                                                                                                 |
| `WORKFLOW_POSTGRES_WORKER_CONCURRENCY` | Start at `2` (allowed 1–4).                                                                                                                                                                       |
| `WORKFLOW_POSTGRES_MAX_POOL_SIZE`      | Start at `4` (allowed 1–10).                                                                                                                                                                      |
| `PORT`, `WORKFLOW_LOCAL_BASE_URL`      | e.g. `3000` and exactly `http://127.0.0.1:3000`.                                                                                                                                                  |
| `WORKFLOW_POSTGRES_ENCRYPTION_KEYS`    | JSON array of objects with unique `id`, effective `from` timestamp or date, and `key` (base64-encoded cryptographically random 32 bytes). Maintain older keys required to decrypt persisted runs. |

Do not set `WORKFLOW_POSTGRES_SKIP_WORKERS=1`, any Vercel deployment ID, or use the same application DB endpoint. The [startup validator](../apps/web/lib/workflow-postgres-startup.ts) enforces these constraints.

3. Configure authenticated ingress before compiling. Self-hosting uses `ENTRY_BOT_PROTECTION=selfhost-rate` at runtime and `NEXT_PUBLIC_ENTRY_BOT_PROTECTION=selfhost-rate` at build. Provision the private `ENTRY_INGRESS_POSTGRES_URL` and `ENTRY_INGRESS_SCOPE_SECRET` using the [dedicated ingress database setup](../ops/selfhost/ingress-limit.md). Keep public admissions closed until startup validation and the release checks pass. This limits authenticated request rates; it does not identify humans. Retain edge abuse protection for anonymous endpoints.
4. Build in a separate builder or with sufficient resources, using the same revision and correct public build-time variables, with isolated build-only configuration instead of production secrets. From the repository root, set `ENTRY_SELF_HOST_RELEASE_SHA` to the exact 40-character Git commit used for the build; use that same immutable release identity for the Workflow deployment.

```sh
pnpm install --frozen-lockfile
export ENTRY_SELF_HOST_RELEASE_SHA="$(git rev-parse HEAD)"
pnpm --dir apps/web exec next build --webpack
```

5. On the host, inject the protected runtime configuration. Confirm the exact two database destinations before applying migrations. Run the following once for a new environment, from the repository root (the pinned World package exposes the bootstrap command):

```sh
pnpm --dir apps/web db:migrate:apply
pnpm --dir apps/web exec bootstrap
```

The first command migrates the application DB; the second initializes the dedicated Workflow DB. Explicitly set `WORKFLOW_POSTGRES_URL` before running bootstrap; never rely on its default connection fallback. For later releases, review migrations and version compatibility first; run the World bootstrap before starting a new pinned World version, while preserving compatible old workers.

6. Start using the app and installed workspace dependencies from the verified build artifact, under a non-root process supervisor with restart and monitoring:

```sh
pnpm --dir apps/web exec next start --hostname 127.0.0.1
```

Expose only the public HTTPS application through a trusted reverse proxy or named tunnel that normalizes forwarded host/protocol headers and rejects client-provided overrides. Block external access to internal Workflow dispatch routes; workers use the private loopback origin. Do not expose the Next.js or PostgreSQL ports directly. Run necessary authenticated cron tasks from a host scheduler exactly once: inspect [the existing schedules](../apps/web/vercel.json), and do not schedule a nonexistent route. Establish private encrypted PostgreSQL base backups and WAL archives, and test restoration independently. Keep workspace archive storage separate.

Entry already registers the PostgreSQL worker in its Node instrumentation. Consult [Workflow's PostgreSQL World guide](https://workflow-sdk.dev/worlds/postgres), [configuration](https://workflow-sdk.dev/worlds/postgres-configuration), and the [Boxd migration design](plans/boxd-production-migration.md) for context. The source includes this path and startup validation; the migration design describes fixture evidence and operational requirements, not a guarantee that your fresh host is production-ready.

## 3. Optional features (configure only what you use)

| Feature                                                                   | Configure only if used                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub installation, PR review and webhooks                               | `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `NEXT_PUBLIC_GITHUB_APP_SLUG`, `GITHUB_WEBHOOK_SECRET`. Use your own app's webhook and permissions.                                                                                                              |
| External applications and integrations                                    | `COMPOSIO_API_KEY`, plus `COMPOSIO_WEBHOOK_SECRET` when receiving integration webhooks. `INTEGRATION_PROVIDER=composio` is the supported registry choice; Executor is not registered.                                                                       |
| Paid web search                                                           | `PARALLEL_API_KEY` or `EXA_API_KEY` with explicit `WEB_SEARCH_POLICY` and a matching `WEB_SEARCH_MAX_COST_MICRO_USD` ceiling. The default 1000 permits Parallel; Exa Lite needs at least 4000, Exa Auto 7000. Provider-side budget limits remain necessary. |
| Tool-output compression, summarization and Auto complexity classification | `SCALEDOWN_API_KEY`.                                                                                                                                                                                                                                        |
| Voice input and text-to-speech                                            | `DEEPGRAM_API_KEY`.                                                                                                                                                                                                                                         |
| Legacy direct image generation                                            | Both `IMAGE_GEN_API_URL` and `IMAGE_GEN_API_KEY`, **or** `OPENAI_API_KEY` with the custom pair unset; optional `IMAGE_GEN_MODEL` and `BLOB_READ_WRITE_TOKEN`. Gateway image migration is not ready for ordinary activation.                                 |
| One-time passes and wallet top-ups                                        | `BACHS_API_KEY`, `BACHS_WEBHOOK_SECRET`, optional `BACHS_BASE_URL`. Entry uses one-time amount-based checkout; no provider product mapping or recurring subscription setup. Use isolated test credentials until verified.                                   |
| Transactional email                                                       | `RESEND_API_KEY`, your verified `EMAIL_FROM` and own `EMAIL_REPLY_TO` together. Blank sender/reply values can fall back to the hosted Entry service's addresses.                                                                                            |
| Scheduled maintenance and alerts                                          | `CRON_SECRET`, optional `TELEGRAM_BOT_TOKEN` plus `TELEGRAM_ALERT_CHAT_ID`.                                                                                                                                                                                 |
| Gateway admin metrics and provider cost reporting                         | `GATEWAY_METRICS_BEARER_KEY` where needed (server-only; distinct from inference credentials), or authentic Vercel runtime OIDC. Optional `ENTRY_BOXD_BILLING_ORG_ID` for your organization and exact host identity.                                         |

**One-time payments:** Entry creates a charge for its own selected pass or wallet top-up. New checkouts do not use Bachs product IDs, a product cart or recurring renewal. Use your own matched sandbox/live API key and webhook secret; verify a one-time payment and credit fulfillment before enabling paid features. Historical product mappings remain in compatibility code for older recurring records only; do not configure them for a new instance.

**Compatibility:** use the canonical names in the example. `APP_URL` is an old fallback for some automation links; `DATABASE_URL` is a historical metrics-only fallback when `POSTGRES_URL` is absent, not a replacement for the application database. Do not enable retired providers, destructive rollout flags, or operational audit/test controls as part of ordinary deployment.

See [`.env.example`](../apps/web/.env.example) for further integrations. Keep ingress private or access-restricted during initial setup. Sign in normally once to create your own account. For the first administrator of your new isolated instance, the authorized database operator can enable `users.is_admin` on exactly one row after verifying your OAuth identity and immutable user ID. Do not enable it for other accounts, bypass authentication or mint ad hoc sessions. Reauthenticate, verify the Admin settings page, and only then open public registration. If enabling email, set your own verified sender domain and reply address.

## 4. Verify before opening to users

- Confirm `GET /api/health` returns HTTP 200 and `status: "ok"`, then verify the homepage and sign-in at your actual HTTPS origin. This endpoint is liveness only, not proof of database, gateway or worker readiness. Check the model catalog and choose an enabled, affordable test model.
- With a test account, run one short approved-budget chat, disconnect and reconnect. It must resume the saved output and finish rather than silently stop.
- Ask the agent to create a small test file and verify its workspace preview. Follow the [workspace archive rollout](workspace-autosave-rollout.md) and [verified cleanup rollout](verified-boxd-cleanup-rollout.md) with one isolated, approved test workspace; verify private backup, restore and provider-side deletion independently. These features are canary-gated: do not enable destructive cleanup globally or claim the default configuration deletes machines automatically.
- Confirm actual charges and credit deductions are consistent; optional integrations left unconfigured must fail gracefully. If enabling PR review, automation or billing, run isolated test cases for those features before going live.
- From source, run `pnpm ci` with the pinned Bun/Node/pnpm toolchain. A green build or open TCP port alone does not prove the worker is functional.

Before an upgrade, preserve the immutable previous artifact and required static assets, verify DB backups and review migrations. Drain or preserve old in-flight workers with their original deployment IDs and compatible code; never assume an old Vercel run can move into PostgreSQL World. For a bad release, roll back traffic only to a schema-compatible previous build; do not blindly reverse migrations or restore databases over newer payments/agent effects.

## Deploy with an AI agent

Copy this prompt into your coding agent, choosing route A or B:

> Deploy my fork of Entry Agents using the selected route in docs/DEPLOYMENT.md. Use the real package scripts, pinned dependency versions and environment names. Work against a fresh isolated database and test account. Ask me to configure missing credentials in the authorized secret store; never print them or add them to Git. Do not deploy to production, spend money or change DNS without my approval. Verify sign-in, one bounded model turn, disconnect/reconnect, workspace archive/restore and deletion in the test environment. Report the immutable release ID, verified results, missing integrations and rollback steps. Do not claim success based on the build alone.

For the local developer workflow, see [CONTRIBUTING.md](../CONTRIBUTING.md). For implementation details, see [the codebase guide](../HOW_TO_UNDERSTAND_THIS_CODEBASE.md).
