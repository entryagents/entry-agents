# Security Policy

## Report a vulnerability privately

If you discover a security issue affecting Entry Agents, please report it through a private channel. **Do not open a public issue or pull request containing exploit details, credentials, customer information, or an unreleased security fix.**

- Preferred: open the repository's [GitHub Security Advisories](https://github.com/entryagents/entry-agents/security/advisories) and choose **Report a vulnerability** if private reporting is available.
- If it is unavailable, contact an Entry Agents maintainer through a verified private channel and request a secure way to share the report.

A useful report includes:

- The affected component, release or commit, and the environment in which it was observed.
- The impact and the conditions needed to reproduce it, with a minimal, sanitized reproduction using accounts and data you control.
- Relevant redacted logs or screenshots, expected behavior, observed behavior, and a way to contact you for clarification.

Never send production credentials, authentication cookies, private repository contents, or unnecessary personal information. Do not attempt to access other users' workspaces, modify production resources, incur charges, or disrupt service while collecting evidence. Give maintainers a reasonable opportunity to investigate and remediate a confirmed issue before public disclosure.

## Scope and supported code

Security fixes are evaluated against the maintained source on the default branch. The hosted service may temporarily run a different reviewed revision; a merged pull request is not proof that the change is deployed. The legacy Desktop code and retired sandbox adapters do not imply ongoing security support or a rollout commitment.

This policy describes engineering boundaries, not a claim of a completed external audit, certification, or absolute security.

## Security architecture

Entry is a cloud coding-agent system. The application, workflow control plane, model gateway, storage, and user execution environments have distinct trust boundaries.

| Boundary                          | Safeguard in the maintained source                                                                                                                                                                                                                                                                    |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account and API access            | Server-side authentication, verified ownership and role checks, validated inputs, and scoped access to chats, projects, workspaces and billing records. Account-sensitive client state is tied to the verified viewer.                                                                                |
| Execution and hosting             | Boxd workspace provisioning requests isolated machines. Hosting resources are protected by exact immutable identity, rather than mutable names, and excluded from workspace control and cost attribution.                                                                                             |
| Workspace file access             | Owner-authorized workspace file operations use bounded, confined guest file access. Unsupported conditions fail closed rather than falling back to unrestricted filesystem operations.                                                                                                                |
| Credentials and integrations      | Provider and service secrets are server-side configuration. Git operations use short-lived, scoped credentials through ephemeral helpers instead of persisting tokens in remote URLs. Repository access, review settings and installation scope are checked against server-owned identities.          |
| Agent tools and untrusted content | Tool permission modes control approval behavior; web-fetch checks restrict access to private network destinations. Treat model outputs, tool results, repository files and external content as untrusted. An agent's permission mode does not replace server-side authorization or sandbox isolation. |
| Streaming and review outputs      | Durable workflow identities and server-authored operation receipts fence state updates. Review publication, chat recovery and terminal-status handling distinguish verified receipts from untrusted model or client text. Review sandboxes are governed by their assigned access policy.              |
| Backups and capacity              | R2 checkpoint publication and deletion settlement use verified archive identity, generation and ownership checks. Ambiguous provider outcomes retain recovery evidence; a timeout or a missing inventory entry alone is not treated as proof of deletion.                                             |
| Billing                           | Entitlement and credit changes use owner-scoped transactional checks, idempotent collection handling and separate credit lots. Provider-reported costs, settled provider charges and customer credit debits are distinct concepts, not interchangeable amounts.                                       |

Relevant implementation areas:

- [Authentication](apps/web/lib/auth/config.ts), [request validation](apps/web/app/api/chat/_lib/request.ts) and [GitHub access](apps/web/lib/github/access.ts).
- [Boxd integration](packages/sandbox/boxd/), [workspace admission](apps/web/lib/db/sandbox-admissions.ts), [writer leases](apps/web/lib/sandbox/workspace-operation-lease.ts), [archive handling](apps/web/lib/sandbox/r2-sandbox-io.ts) and [confined file access](packages/sandbox/boxd/workspace-file-helper.ts).
- [Agent web fetch](packages/agent/tools/fetch.ts) and [shell permissions](packages/agent/tools/bash.ts).
- [Workflow entry point](apps/web/app/workflows/chat.ts), [review admission](apps/web/lib/db/pr-review-admission.ts) and [billing ledger](apps/web/lib/billing/credit-ledger.ts).

## Operational boundaries and known limitations

- A verified backup is not a universal write-flush guarantee. Background writers, concurrent operations and ambiguous provider responses require separate fencing. Existing archive pointers should survive failed recovery attempts. The destructive cleanup rollout remains explicitly restricted until its writer-quiescence, provider-outcome and recovery gates are satisfied; do not bypass them to reclaim capacity.
- Legacy workspace references without authoritative deletion evidence require scoped reconciliation. Do not bulk-delete by name, clear a live allocation to make usage look lower, or treat a successful database update as provider deletion.
- Provider-level isolation, permissions, retention and billing are external dependencies. Their guarantees and the configured operating environment must be verified for a release; source checks alone cannot certify them.
- A passing test suite or a review with zero reported findings is not a complete security audit. Regression tests must accompany important boundary changes, and rollout checks must confirm the exact reviewed artifact and preserve active workflows.
- Logs, telemetry, support reports and tests should contain only the information needed to diagnose a problem. Record identifiers and sanitized state where possible, not raw prompts, hidden reasoning, tokens, credentials or private file contents.

For workspace lifecycle decisions, read the [verified cleanup rollout guide](docs/verified-boxd-cleanup-rollout.md). The [Boxd cost telemetry guide](docs/operations/boxd-costs.md) explains the accounting and hosting-resource separation.

## Maintainer checklist

1. Verify authentication, authorization, tenant ownership and scope independently of any browser-provided state.
2. Treat provider calls and background steps as fallible and potentially ambiguous. Require durable idempotency, exact-identity checks and safe handling of retries before changing irreversible resources.
3. Test the actual API/workflow boundary, including rejection paths, stale state, concurrent operations, malformed input and provider failures.
4. Keep secrets and private data outside commits, logs, guest environments and public reports; rotate affected material through the appropriate secure channel if a compromise is confirmed.
5. Review dependencies and deployment configuration, retain a recoverable release, and verify health before and after rollout. Do not confuse code review, CI, merge, deployment and production verification.

See the [Privacy Policy](https://entry-agents.dev/privacy) for the hosted service's privacy information.
