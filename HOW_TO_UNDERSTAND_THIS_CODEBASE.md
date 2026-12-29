# How to understand Entry Agents

This is the map for developers and coding agents working in the repository. Start with the [README](README.md), then use this guide to trace a real request instead of assuming similarly named files share the same responsibility.

**Scope:** updated against the source on `main` following PR [#694](https://github.com/entryagents/entry-agents/pull/694) (December 29, 2026). A checked-in implementation, draft design or passing fixture is not proof of a live rollout.

## 1. System boundaries

```mermaid
flowchart TB
    subgraph Client["Client"]
        Chat["Chat and composer"]
        Work["Workspace, file tree, terminal, preview"]
        Settings["Billing, GitHub, reviews and automations"]
    end
    subgraph Server["Next.js web host"]
        API["Authenticated route handlers"]
        Persistence["Drizzle queries and receipts"]
        Workflow["Workflow DevKit<br/>workflow and step boundary"]
        Agent["AI SDK runtime<br/>tools, context, subagents"]
    end
    subgraph Infrastructure["Separate services"]
        AppDB[("Application PostgreSQL")]
        World[("Workflow World / state")]
        Gateway["Entry Gateway"]
        Sandbox["Boxd workspace VMs"]
        Storage[("Private R2 archives")]
        GitHub["GitHub App / OAuth"]
    end
    Chat --> API
    Work --> API
    Settings --> API
    API --> Persistence --> AppDB
    API --> Workflow --> World
    Workflow --> Agent
    Agent --> Gateway
    Agent --> Sandbox
    Sandbox --> Storage
    API --> GitHub
    Workflow -. "resumable stream" .-> Chat
```

Think of a chat, workflow run, model call, physical sandbox and archived workspace as different objects with separate identities and lifecycles. A chat may outlive a workflow, a workflow may run with no workspace, and a workspace reference may outlive the VM.

## 2. Where the code lives

| Location                                                        | Responsibility                                                                                                           |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `apps/web/app/`                                                 | Next.js routes, pages, layouts, session chat UI and durable workflows.                                                   |
| `apps/web/components/`, `apps/web/hooks/`                       | Shared web UI, composer, model picker, sidebar, workspace and client state.                                              |
| `apps/web/lib/`                                                 | Authentication, admission, billing, database, GitHub, review automation, media, previews, telemetry and domain policies. |
| `packages/agent/`                                               | AI SDK ToolLoopAgent implementation, model adapters, system prompts, tools, skills, subagents and context management.    |
| `packages/sandbox/`                                             | Shared sandbox interface, provider registry, Boxd and trusted local adapters, process and file access.                   |
| `packages/shared/`, `packages/tsconfig/`                        | Cross-package utilities and shared TypeScript configuration.                                                             |
| `apps/desktop/`, `apps/desktop-backend/`, `apps/entry-desktop/` | Separate desktop client/back-end workspaces. Web-first changes should not assume desktop parity.                         |
| `ops/selfhost/`, `docs/`, `scripts/`                            | Operational tasks, architecture and rollout notes, repository tooling.                                                   |

Use the [actual file tree](.) and the package manifests to verify an unfamiliar path. The Entry Gateway is a **separate service** consumed by this repository; its model routing internals do not live here.

## 3. Chat execution and stream recovery

Trace from [the chat API](apps/web/app/api/chat/) and [the session chat component](apps/web/app/sessions/%5BsessionId%5D/chats/%5BchatId%5D/session-chat-content.tsx):

1. The server authenticates the requesting user, checks the session/chat owner and plan permissions, and admits the turn. Admission and billing ownership are separate concerns from UI activity.
2. The server starts or reconnects to a durable `runAgentWorkflow` in [chat.ts](apps/web/app/workflows/chat.ts). The workflow persists its execution through the configured Workflow World.
3. The model/tool step invokes [open-agent.ts](packages/agent/open-agent.ts). The model adapter uses the authorized Entry Gateway; tools may need workspace access but fresh text-only work does not require a VM.
4. UI messages are streamed while durable checkpoints, tool results and usage receipts are persisted. The client can reconnect, recover from server snapshots and preserve newer local work.
5. A terminal result or interruption must be reconciled with the exact run identity. Clear the stream/billing ownership only for the run that owns it. A stale client chunk or a late cleanup must not erase a newer turn.
6. Steering, queued prompts and explicit stop/cancellation have their own receipts and ownership checks.

Relevant modules:

- [chat workflow](apps/web/app/workflows/chat.ts), [sandbox runtime resolution](apps/web/app/workflows/chat-sandbox-runtime.ts), [post-finish settlement](apps/web/app/workflows/chat-post-finish.ts)
- [stream merging](apps/web/lib/chat/merge-preserving-local-work.ts), [stream divergence](apps/web/lib/chat/stream-divergence-tracker.ts), [synthetic terminal receipt](apps/web/lib/chat/synthetic-terminal-text.ts)
- [chat and session queries](apps/web/lib/db/sessions.ts), [workflow recovery](apps/web/lib/workflow-run-recovery.ts), [instrumentation](apps/web/instrumentation.ts)

Don't move non-serializable clients, Node-only SDKs, functions or credentials across the workflow-to-step serialization boundary. Construct host connectors in the server-side step. Don't treat a closed SSE connection as a stopped workflow.

## 4. Runtime, models and context

[open-agent.ts](packages/agent/open-agent.ts) builds the agent and tool loop; [models.ts](packages/agent/models.ts) handles provider adapters. The web catalog in [models-with-context.ts](apps/web/lib/models-with-context.ts) and [model reasoning](apps/web/lib/model-reasoning.ts) govern model availability and reasoning configuration. Model IDs, context limits and pricing come from the configured gateway catalog and applicable account/model policies.

The system prompt separates a cache-stable core from changing workspace/user context. Tool result trimming and [context management](packages/agent/context-management/) reduce unnecessary payloads; durable [workflow compaction](apps/web/app/workflows/chat-compaction.ts) and checkpoint records preserve continuity across segments. Compaction must preserve usable evidence, tool-call/result pairing, approved state and current ownership. Never clear the original conversation just to shrink a model request.

Review [durable context architecture](docs/durable-context-architecture.md) before changing cache, compaction, continuation or replay contracts. An optimization requiring a trustworthy provider-route revision must remain disabled when that identity is unknown.

Tool families live in [tools](packages/agent/tools/), subagents in [subagents](packages/agent/subagents/) and [team](packages/agent/team/). Specialized unattended instructions are in [unattended-prompt.ts](packages/agent/unattended-prompt.ts). Text, image generation and external tools have different capability/cost contracts; image features depend on configured policies and providers ([architecture](docs/architecture/gateway-image-generation.md), [safety](docs/image-generation-safety.md)).

## 5. Cloud workspace lifecycle

```mermaid
flowchart LR
    Demand["Tool or explicit<br/>workspace demand"] --> Admission["Admission policy<br/>owner, queue and capacity"]
    Admission --> Reservation["Durable reservation / receipt"]
    Reservation --> VM["Provision or reconnect"]
    VM --> Work["Authorized workspace I/O"]
    Work --> Checkpoint["Private archive checkpoint"]
    Checkpoint --> Recovery["Verified restore or<br/>safe cleanup"]
    Recovery --> Admission
```

The cloud provider is **Boxd**. [registry.ts](packages/sandbox/registry.ts) selects an adapter via provider capabilities. The local adapter is for trusted environments, not cloud isolation; Modal and Novita are retained migration representations, not active provider choices. Vercel's Workflow/hosting integration is distinct from its retired sandbox runtime.

Start with:

| Concern                                      | Source                                                                                                                                                                                                                                                                                       |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Admission / queue / physical capacity        | [sandbox-admissions.ts](apps/web/lib/db/sandbox-admissions.ts), [admission-policy.ts](apps/web/lib/sandbox/admission-policy.ts), [sandbox-limits.ts](apps/web/lib/billing/sandbox-limits.ts)                                                                                                 |
| Creating or reconnecting a VM                | [provisioning.ts](apps/web/lib/sandbox/provisioning.ts), [sandbox-provisioning workflow](apps/web/app/workflows/sandbox-provisioning.ts), [Boxd adapter](packages/sandbox/boxd/)                                                                                                             |
| Idle state, lifecycle and writer ownership   | [lifecycle.ts](apps/web/lib/sandbox/lifecycle.ts), [sandbox-lifecycle workflow](apps/web/app/workflows/sandbox-lifecycle.ts), [workspace-operation-lease.ts](apps/web/lib/sandbox/workspace-operation-lease.ts)                                                                              |
| Checkpointing, archive identity and recovery | [workspace-autosave.ts](apps/web/lib/sandbox/workspace-autosave.ts), [workspace-autosave workflow](apps/web/app/workflows/workspace-autosave.ts), [r2-sandbox-io.ts](apps/web/lib/sandbox/r2-sandbox-io.ts), [recorded-archive-restore.ts](apps/web/lib/sandbox/recorded-archive-restore.ts) |
| Destructive cleanup and ambiguity            | [verified-boxd-cleanup.ts](apps/web/lib/sandbox/verified-boxd-cleanup.ts), [verified-cleanup-maintenance.ts](apps/web/lib/sandbox/verified-cleanup-maintenance.ts), [delete-receipt.ts](packages/sandbox/boxd/delete-receipt.ts)                                                             |
| Provider metering and stale references       | [retained-capacity-diagnostics.ts](apps/web/lib/sandbox/retained-capacity-diagnostics.ts), [admin sandbox costs API](apps/web/app/api/admin/sandbox-costs/), [Boxd cost operations](docs/operations/boxd-costs.md)                                                                           |

Critical invariants:

- Acquire physical capacity before a create. Count exact machine identities separately from pending or uncertain reservations; don't release a slot just because a list is empty or an allocation timed out.
- Don't terminate a running peer workspace to make room for a new request.
- A checkpoint must be scoped to the owner, current workspace generation and verified archive. An unconfirmed restore must not publish an empty workspace as success.
- Preserve the last recoverable archive on failed or ambiguous uploads. Confirm provider outcome before settling identity and releasing capacity.
- Destructive cleanup is deliberately gated. Keep production hosting identity separate from customer workspaces. Read [verified cleanup rollout](docs/verified-boxd-cleanup-rollout.md) and [autosave rollout](docs/workspace-autosave-rollout.md); do not turn test canaries into default production behavior.

## 6. Data, billing and access

Application persistence uses PostgreSQL through Drizzle. [schema.ts](apps/web/lib/db/schema.ts) is the schema source, with generated SQL and metadata under [migrations](apps/web/lib/db/migrations/). Don't bypass migrations in shared environments.

| Data group            | Tables / boundary                                                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Accounts and sessions | Better Auth tables, users and sessions; session owner is the authentication boundary.                                                               |
| Chat continuity       | chats, chat_messages, chat_continuity_heads/events, chat_ingress_attempts, compaction_checkpoints; preserve run and receipt identity.               |
| Workflow observations | workflow_runs, workflow_run_steps, workflow_run_telemetry and chat_diagnostic_events; telemetry is not an authorization source.                     |
| Workspace admission   | sandbox_admissions plus session lifecycle/identity fields; allocation reservations and physical machine IDs are distinct.                           |
| Billing               | credit_lots, credit_transactions, billing events and operation hold records; provider settlement, available credit and historical reporting differ. |
| Managed jobs          | automations, automation_runs and pr_review_runs; expose separately from ordinary chat navigation.                                                   |

Billing rules are in [plans.ts](apps/web/lib/billing/plans.ts), [credit-ledger.ts](apps/web/lib/billing/credit-ledger.ts), [credit-lots.ts](apps/web/lib/billing/credit-lots.ts), [cycle-boundaries.ts](apps/web/lib/billing/cycle-boundaries.ts), [process-charge.ts](apps/web/lib/billing/process-charge.ts) and [billing webhook](apps/web/app/api/billing/webhook/route.ts).

Paid plan passes have explicit entitlement periods. Keep their grants separate from purchased or gifted balances and prior-cycle usage. Never infer a new paid period from a UI status, expired subscription or unverified webhook. Use UTC calendar/time arithmetic, owner-scoped transactional writes and idempotent usage references. [Sandbox metering](apps/web/lib/billing/sandbox-overflow-ledger.ts) tracks resource allowance and overflow separately from model usage. Provider metered cost, posted provider charge and customer ledger debit are not interchangeable.

Auth starts in [Better Auth config](apps/web/lib/auth/config.ts) and [session helpers](apps/web/lib/session/). Verify owner, role, plan access and current repository/installation identity at the server boundary. Client affordances and prior access checks are not authorization.

## 7. Reviews and automations

The public GitHub webhook is in [github/webhook](apps/web/app/api/github/webhook/). Automatic requests, run admission and terminal publication live in [lib/review](apps/web/lib/review/), [pr-review-admission.ts](apps/web/lib/db/pr-review-admission.ts) and [automations/runner.ts](apps/web/lib/automations/runner.ts).

Reviews and automations use shared durable agent execution, with task-specific instructions, access policy and output/terminal contracts. Keep webhook deduplication, exact repository/PR identity, verified head, review findings and GitHub publication distinct. A model's narration or tool attempt is not a published review receipt.

Scheduled automation uses [automation-scheduler.ts](apps/web/app/workflows/automation-scheduler.ts), [scheduler-control.ts](apps/web/lib/automations/scheduler-control.ts) and [database queries](apps/web/lib/db/automations.ts). Scheduler handoff and replay are operational state changes: don't duplicate a task on ambiguous acknowledgment. Read [review bot reliability](docs/review-bot-reliability.md) and [automation design](docs/plans/automation-and-pr-review.md).

## 8. UI and security

Web routes live under [apps/web/app](apps/web/app/). Shared components, hooks and styles use [apps/web/components](apps/web/components/), [apps/web/hooks](apps/web/hooks/) and [globals.css](apps/web/app/globals.css).

- Chat, sidebar and composer: start with the [session chat route](apps/web/app/sessions/%5BsessionId%5D/chats/%5BchatId%5D/) and [composer](apps/web/components/composer/).
- Model selection: [model-selector-compact.tsx](apps/web/components/model-selector-compact.tsx), context/usage views and gateway catalog.
- Workspace: [workspace components](apps/web/components/workspace/), [session API](apps/web/app/api/sessions/), [preview](apps/web/lib/preview/) and [terminal](apps/web/lib/terminal/) helpers.
- Billing: [billing API](apps/web/app/api/billing/), [settings](apps/web/app/settings/), [usage](apps/web/app/usage/).
- Admin diagnostics: [admin API](apps/web/app/api/admin/), [admin libraries](apps/web/lib/admin/), [telemetry](apps/web/lib/telemetry/).

Use [UI design principles](docs/ui-design-principles.md) and [coverage registry](docs/ui-coverage-foundation.md). The registry is an inventory, not proof of visual or behavioral quality. Keep compact, accessible controls; check both mobile and desktop and preserve the current user's pending edits, focus and stream continuity. Never show stale previous-account data or raw internal errors.

Review [SECURITY.md](SECURITY.md) and [AGENTS.md](AGENTS.md) before touching permissions, workspace file access, secrets, scopes, browser bridges or external connectors.

## 9. Deployment and verification

The application uses Next.js with Workflow DevKit. Self-hosted operation is implemented by [workflow-postgres-startup.ts](apps/web/lib/workflow-postgres-startup.ts) and [instrumentation.ts](apps/web/instrumentation.ts). It validates explicit backend selection, a dedicated loopback Workflow PostgreSQL instance, deployment/job identity, worker limits and encryption-key configuration. Application PostgreSQL must be separate. Keep provider credentials, host identity and workspace resources isolated.

Boxd hosting costs and customer machine usage are distinct; see [Boxd costs](docs/operations/boxd-costs.md). The provider deployment, configured domain, exact active release and currently running workflows should be verified independently of GitHub state. Don't assume that a push, passing CI or source merge deployed safely.

For changes:

```bash
pnpm check
pnpm typecheck
pnpm test:isolated
pnpm --dir apps/web db:check
```

The [CI workflow](.github/workflows/ci.yml) uses Node 24, the pinned pnpm version and Bun 1.3.12; it runs tests in isolation so process-global mocks do not leak into unrelated suites. A focused Bun test should use the repository's preload where appropriate:

```bash
bun test --preload ./scripts/test-server-only-preload.ts path/to/file.test.ts
```

Migrate only a disposable database you control. Use synthetic inputs and fixtures before spending provider credits. For a behavioral bug, reproduce the failure at the real entry point, fix the cause, add a regression test and document what you could not verify. For security, billing and destructive lifecycle changes, require an independent review and a scoped operational verification, not just a passing mock.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the contributor checklist and [Lessons learned](docs/agents/lessons-learned.md) for recurring traps.
