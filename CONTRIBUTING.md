# Contributing to Entry Agents

Entry is open source. Useful contributions include focused bug fixes, tested reliability improvements, documentation, accessibility, compact interface refinements and better diagnostics. We value changes that make the product more dependable and affordable, not changes that merely increase its feature count.

## Before you start

- Read [AGENTS.md](AGENTS.md), [the codebase guide](HOW_TO_UNDERSTAND_THIS_CODEBASE.md), [code style](docs/agents/code-style.md) and [lessons learned](docs/agents/lessons-learned.md).
- For significant architectural or behavioral changes, explain the problem, existing behavior and intended result before rewriting large sections.
- For suspected vulnerabilities, follow [SECURITY.md](SECURITY.md), not a public exploit report.

## Local development

Use Node.js **24.x**, the repository's pinned **pnpm 11.5.1**, and **Bun 1.3.12** for test execution. Use pnpm exclusively for dependencies; don't introduce npm or Yarn lockfiles. Keep the existing supply-chain/version controls in `pnpm-workspace.yaml` intact.

```bash
git clone https://github.com/entryagents/entry-agents.git
cd entry-agents
pnpm install --frozen-lockfile
cp apps/web/.env.example apps/web/.env.local
```

Follow the [README quick start](README.md) for local configuration. Create a disposable development database and credentials with the smallest appropriate scope. Never point a test, local app, preview deployment or migration at production. Never commit credentials, provider tokens, user data, raw logs containing secrets or generated build artifacts.

Start development:

```bash
pnpm web
```

If you need to synchronize with upstream, prefer a normal merge of the latest `main` rather than rewriting shared history. Keep work on a focused branch.

## Engineering expectations

- Match existing module structure and naming: kebab-case files, camelCase functions, PascalCase types. Prefer explicit types, `unknown` plus validation, and focused helpers over `any`.
- Keep authenticated owner/role/plan checks, input validation, billing authority and provider operation boundaries on the server. A client check does not grant access.
- Preserve workflow and run identity during retries or reconnects. Respect the workflow-to-step serialization boundary; don't add Node, DB or sandbox SDK top-level imports to workflow modules.
- Don't treat timeouts, lost acknowledgments or negative listing results as proof a provider operation failed or succeeded. Preserve prior workspace/archive identity until the correct evidence exists.
- Keep financial and lifecycle changes idempotent. Do not grant extra paid entitlement, duplicate charges, delete another run's workspace or silently discard saved user work.
- Default to synthetic fixtures, fake clocks and local databases. Real provider calls cost money. Do not exercise live customer resources, webhooks, payments, destructive deletion or production rollout merely to prove a patch.
- When changing UI, read [the unslop skill](.agents/skills/unslop/SKILL.md). Verify at least 375px mobile and 1440px desktop, including keyboard focus, light/dark modes where applicable, waiting/error states and no horizontal overflow. Preserve current compact proportions and shared chat interaction patterns. The [UI coverage registry](docs/ui-coverage-foundation.md) is an inventory, not visual certification.

## Database changes

The schema is [apps/web/lib/db/schema.ts](apps/web/lib/db/schema.ts). If you edit it:

```bash
pnpm --dir apps/web db:generate
pnpm --dir apps/web db:check
```

Commit the schema, generated SQL and migration metadata together. Review the SQL and test it against an isolated database before applying it anywhere else. Don't use `db:push` against shared or production databases.

The web build can apply migrations. If you run a production-style build, first check the database URL and build environment. Use an isolated database, and use the repository's preview migration safeguards rather than bypassing them.

## Testing

Run focused tests first. The repository uses colocated Bun tests; many files mock modules, so the full suite intentionally launches files in isolated processes.

```bash
bun test --preload ./scripts/test-server-only-preload.ts path/to/file.test.ts
pnpm test:isolated
pnpm --dir apps/web typecheck
```

A regression test should demonstrate the failure before the fix, then prove the expected behavior when possible. Exercise cancellation, retry, duplicate delivery, ownership changes, stale responses and the actual user-facing entry point when relevant. A pure function test and a real integration test establish different things; label them correctly. If a local PostgreSQL fixture is required, use the fixture's explicit loopback-only environment and never fall back to a production URL.

Before marking a pull request ready, run:

```bash
pnpm check
pnpm typecheck
pnpm test:isolated
pnpm --dir apps/web db:check

# Same quality gates in one command:
pnpm run ci
```

Use `pnpm fix` when needed, then inspect the diff and rerun the checks. The [GitHub CI workflow](.github/workflows/ci.yml) also runs the workflow unit tests. Passing CI does not prove a provider integration, visual result or production rollout.

## Pull requests

1. Open a focused PR against `main`. If work is incomplete, use a draft.
2. Describe the problem, root cause or design decision, and why the proposed change is scoped appropriately.
3. Include test results and any reproduction steps. For UI changes, include actual mobile and desktop evidence.
4. Explain architectural, billing, security, migration or deployment risks, and what is intentionally outside the change.
5. Address review findings. Review the exact head commit, not an earlier version of a branch.

Useful PR description:

```text
Problem
- What failed, or what behavior is missing?

Changes
- What changed, and why?

Verification
- Commands, fixtures, browser coverage and results.

Risks / not verified
- Remaining limitations, migration or rollout considerations.
```

For high-risk operations, require a separate review and explicit operational verification. Keep production deployment separate from merging source. A successful review or source merge is not confirmation of a production rollout.

Update [lessons learned](docs/agents/lessons-learned.md) when a mistake, bug or new invariant could help the next contributor avoid the same failure. Keep it factual and leave confidential operational data out of the repository.

Thank you for helping make Entry better.
