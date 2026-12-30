<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="apps/web/public/logo-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="apps/web/public/logo-light.png">
    <img src="apps/web/public/entry-logo.png" alt="Entry Agents" width="88" height="88">
  </picture>

  <h1>Entry Agents</h1>
  <p><strong>Build in the cloud. Keep your work moving when you go offline.</strong></p>

  <p>
    <a href="https://entry-agents.dev/get-started"><strong>Start building</strong></a> ·
    <a href="https://entry-agents.dev/guide">Builder guide</a> ·
    <a href="https://entry-agents.dev/pricing">Pricing</a> ·
    <a href="https://entry-agents.dev/model">Models</a>
  </p>

  <p>
    <img alt="Project status: Beta" src="https://img.shields.io/badge/Status-Beta-64748B?style=flat-square">
    <a href="LICENSE.md"><img alt="MIT License" src="https://img.shields.io/badge/License-MIT-2ea44f?style=flat-square"></a>
    <img alt="Next.js 16" src="https://img.shields.io/badge/Next.js-16-000000?style=flat-square&logo=next.js&logoColor=white">
    <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white">
    <img alt="React 19" src="https://img.shields.io/badge/React-19-087EA4?style=flat-square&logo=react&logoColor=white">
    <img alt="PostgreSQL" src="https://img.shields.io/badge/PostgreSQL-4169E1?style=flat-square&logo=postgresql&logoColor=white">
    <img alt="pnpm workspace" src="https://img.shields.io/badge/pnpm-11-F69220?style=flat-square&logo=pnpm&logoColor=white">
  </p>
</div>

Entry is an open-source, cloud-based coding-agent workspace. Give an AI agent a task and a real Linux environment where it can read and edit files, run commands, test software, preview applications and deliver changes back to a GitHub repository. Use the hosted product or run your own instance with the cloud and compatible model gateway of your choice.

Entry is built with Nigerian developers in mind, where unreliable electricity, inconsistent connectivity and limited hardware can interrupt a good day of building. Durable execution separates the agent's work from the browser connection. Leave the tab, reconnect later and pick up the work that the server has saved. Runs still obey model, time, credit and workspace limits.

## What you can do

| Capability                     | What it means                                                                                                                          |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Cloud coding**               | Start with a prompt, files or a GitHub repository, then work with an agent in an isolated Linux workspace.                             |
| **Durable execution**          | Agent turns execute on the server as workflows. The chat reconnects to the saved run and its output.                                   |
| **Workspace tools**            | Inspect and edit files, execute shell commands, install dependencies, run tests and use port-based previews.                           |
| **Models and context**         | Choose models from Entry Gateway or another compatible gateway, with reasoning controls, context management and usage visibility.      |
| **GitHub**                     | Connect repositories, inspect changes and create commits or pull requests through configured, authorized integrations.                 |
| **PR reviews and automations** | Configure automated repository reviews and scheduled agent tasks, with eligibility and cost controls.                                  |
| **Steering and follow-ups**    | Send instructions while a turn is running, or queue a follow-up rather than restarting a healthy run.                                  |
| **Workspace continuity**       | Restore saved workspace archives when recovery evidence is available. A failed restore is not treated as a successful empty workspace. |

Capabilities depend on the configured providers, user permissions, plan and deployment. For current availability and limits, see the [hosted builder guide](https://entry-agents.dev/guide) and [pricing page](https://entry-agents.dev/pricing). This README describes the source repository; a merge into `main` is not proof that the change is deployed on the hosted service.

## Deploy your own Entry

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fentryagents%2Fentry-agents&root-directory=apps%2Fweb&project-name=entry-agents&env=POSTGRES_URL,BETTER_AUTH_SECRET&envDescription=Use%20a%20fresh%20isolated%20application%20database%20and%20unique%20authentication%20secret.%20Configure%20the%20remaining%20settings%20in%20the%20deployment%20guide.&envLink=https%3A%2F%2Fgithub.com%2Fentryagents%2Fentry-agents%2Fblob%2Fmain%2Fdocs%2FDEPLOYMENT.md%231-before-you-start-both-routes)

Deploy to Vercel or self-host on an always-on Linux VM from your preferred cloud provider. Both options use the same agent engine. Follow the [deployment guide](docs/DEPLOYMENT.md), including the copyable prompt for AI coding agents. The button opens Vercel setup; configure your own services before launching.

## How Entry works

```mermaid
flowchart LR
    UI["Web client<br/>chat · workspace · settings"]
    API["Next.js API<br/>auth · admission · billing"]
    WF["Durable Workflow<br/>agent turns · recovery"]
    AG["Agent runtime<br/>AI SDK · tools · context"]
    GW["Compatible gateway<br/>models · pricing"]
    VM["Boxd workspace<br/>isolated Linux VM"]
    DB[("Application PostgreSQL<br/>chats · credits · receipts")]
    R2[("Private R2<br/>workspace archives")]

    UI --> API
    API --> WF
    WF --> AG
    AG --> GW
    AG --> VM
    API --> DB
    WF --> DB
    VM --> R2
    WF -. "resumable output" .-> UI
```

The browser, workflow engine, model gateway and sandbox are separate layers. A VM can be unavailable even when the chat exists. Likewise, a recorded sandbox reference is not evidence that a machine is still running or has been deleted.

- **Web:** Next.js 16 App Router, React 19, Tailwind CSS, Better Auth and Drizzle.
- **Agent:** Vercel AI SDK 6, ToolLoopAgent, scoped tools and subagents, cache-aware context and compaction.
- **Execution:** Managed Vercel Workflow or self-hosted PostgreSQL Workflow on your own infrastructure. Boxd provides the current production workspace sandbox adapter, independently of where you host Entry.
- **Storage:** Application PostgreSQL (Neon-compatible), with optional Cloudflare R2 workspace archives.
- **Model routing:** [Entry Gateway](https://github.com/thirdbase1/entry-gateway) is Entry’s companion model router. The gateway layer supports a configurable API endpoint, so compatible gateways can be used too. Full model, streaming, tool-call and usage support depends on the gateway contract; see [gateway setup](docs/DEPLOYMENT.md#model-gateway-options).

For the full architecture, including boundaries and source entry points, read [How to understand this codebase](HOW_TO_UNDERSTAND_THIS_CODEBASE.md).

## Getting started

### Use the hosted application

1. [Sign in](https://entry-agents.dev/login).
2. Start a new chat. Connect a GitHub repository if you want to work with existing code.
3. Describe the goal and select a model. Review any requested permissions.
4. Open the workspace to inspect files, check changes or preview the application.

A practical prompt:

> Build a small responsive application. Keep the implementation simple, run the relevant tests, explain any remaining limitations, and show me the changes before creating a pull request.

### Run the source locally

You need:

- Node.js **24.x**
- pnpm **11.5.1**, as pinned in the root `package.json`
- Bun **1.3.12** for the test suites
- An isolated PostgreSQL development database and authorized development provider credentials for the features you plan to exercise

Clone the repository and install dependencies:

```bash
git clone https://github.com/entryagents/entry-agents.git
cd entry-agents
pnpm install --frozen-lockfile
cp apps/web/.env.example apps/web/.env.local
```

Fill in the development environment using [the example configuration](apps/web/.env.example). Use `http://localhost:3000` for the local site/auth URL and configure matching OAuth callbacks. Never use production credentials in a local checkout.

| Configuration                                                   | Purpose                                                                                                      |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `POSTGRES_URL`                                                  | Application database                                                                                         |
| `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `NEXT_PUBLIC_SITE_URL` | Authentication and site origin                                                                               |
| `GATEWAY_BASE_URL`, `GATEWAY_API_KEY`                           | Authorized model routing                                                                                     |
| `BOXD_API_KEY` or `BOXD_TOKEN`                                  | Authorized cloud workspace provider                                                                          |
| OAuth and GitHub App credentials                                | Sign-in, repository access and webhooks                                                                      |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`     | Optional private workspace archive storage (see [archive rollout notes](docs/workspace-autosave-rollout.md)) |
| Bachs, Redis/KV, search, MCP and email settings                 | Optional integration and operational features                                                                |

Initialize a **disposable development database**, then launch the app:

```bash
# The migration script reads POSTGRES_URL from its environment.
# Only run this against the database you provisioned for development.
(cd apps/web && node --env-file=.env.local lib/db/migrate.ts)
pnpm web
```

Open [http://localhost:3000](http://localhost:3000). A full agent turn needs an authorized compatible model gateway; production sandbox work requires authorized Boxd access. The local sandbox adapter is for trusted development, tests and desktop contexts, not multi-tenant production isolation. Prefer fixtures to paid provider requests when developing.

## Repository structure

```text
entry-agents/
├── apps/
│   ├── web/                # Product UI, HTTP APIs and durable workflows
│   ├── desktop/            # Existing Tauri desktop application
│   ├── desktop-backend/    # Dedicated desktop backend
│   └── entry-desktop/      # Separate desktop client implementation
├── packages/
│   ├── agent/              # Agent runtime, tools, skills and subagents
│   ├── sandbox/            # Sandbox contracts, providers and workspace I/O
│   ├── shared/             # Shared utilities
│   └── tsconfig/           # TypeScript configuration
├── docs/                   # Architecture, rollout and engineering notes
├── ops/                    # Self-host operations and maintenance
└── scripts/                # Build, test and maintenance helpers
```

The web application is the primary contributor entry point. Desktop variants are separate workspaces, not drop-in replacements for its workflow/API implementation.

## Development commands

Run these from the repository root unless the command specifies a directory:

```bash
pnpm web                        # Web development server
pnpm check                      # Lint and formatting
pnpm fix                        # Apply lint and formatting fixes
pnpm typecheck                  # Workspace type checking
pnpm test:isolated               # Run Bun test files in isolation
pnpm --dir apps/web db:check     # Validate schema and migration consistency
pnpm run ci                     # Complete local CI pipeline
```

For database schema changes, use `pnpm --dir apps/web db:generate` and commit the generated migration and metadata. Never push schema changes directly into a shared database.

See [Contributing](CONTRIBUTING.md) for focused tests, conventions, UI quality and PR review expectations.

## Self-hosting and deployment

Entry can run on Vercel, a Linux VM from a cloud provider, or your own always-on server using its self-hosted PostgreSQL Workflow World path. Hosting the web server is independent of the workspace sandbox provider: the current cloud workspace adapter is Boxd, even if Entry itself runs elsewhere. For self-hosted production, the entry point validates a dedicated loopback workflow database, separate from application PostgreSQL, with encrypted workflow data and an explicit deployment identity. See [workflow startup validation](apps/web/lib/workflow-postgres-startup.ts) and [Boxd operational cost accounting](docs/operations/boxd-costs.md).

Treat deployment as its own verification step: use isolated databases, private secrets, provider credentials scoped to their role, and verified workload handoff. Production builds can run database migrations. Build with the correct environment; do not point preview builds at production.

Workspace backups and destructive cleanup involve additional safety gates. Read [verified cleanup rollout](docs/verified-boxd-cleanup-rollout.md) and [workspace autosave rollout](docs/workspace-autosave-rollout.md) before changing them. Do not enable destructive canaries or backup garbage collection globally from a quick-start guide.

## Documentation

| Resource                                                             | Purpose                                           |
| -------------------------------------------------------------------- | ------------------------------------------------- |
| [Deployment guide](docs/DEPLOYMENT.md)                               | Vercel, self-hosting and compatible gateway setup |
| [Codebase guide](HOW_TO_UNDERSTAND_THIS_CODEBASE.md)                 | System map, data flow and navigation by task      |
| [Agent instructions](AGENTS.md)                                      | Repository-specific contributor and coding rules  |
| [Code style](docs/agents/code-style.md)                              | TypeScript, validation and module conventions     |
| [Lessons learned](docs/agents/lessons-learned.md)                    | Engineering failures and regression lessons       |
| [Durable context architecture](docs/durable-context-architecture.md) | Compaction, continuation and context contracts    |
| [Review bot reliability](docs/review-bot-reliability.md)             | Review lifecycle, evidence and publication        |
| [Security policy](SECURITY.md)                                       | Reporting vulnerabilities responsibly             |
| [Contributing](CONTRIBUTING.md)                                      | Local verification, migrations and PR workflow    |

Machine-readable product docs: [llms.txt](https://entry-agents.dev/llms.txt) · [llms-full.txt](https://entry-agents.dev/llms-full.txt).

## License

Entry Agents is licensed under the [MIT License](LICENSE.md). It is derived from [vercel-labs/open-agents](https://github.com/vercel-labs/open-agents) (Copyright © 2026 Vercel, Inc.) and extended with durable cloud execution, workspace management, billing, reviews and automation. Thank you to the upstream and open-source contributors who made it possible.
