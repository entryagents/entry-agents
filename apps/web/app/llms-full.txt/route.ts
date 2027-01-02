import { SITE_URL } from "@/lib/site";

/**
 * llms-full.txt — the extended, answer-engine-shaped version of
 * /llms.txt. Kept in plain text so LLM crawlers can ingest the whole
 * product story without DOM noise: definitions, how sessions work,
 * pricing semantics and model support, written declaratively.
 */
const content = `# Entry Agents — full context for LLMs

> Entry Agents is an AI coding workspace for building software from an idea, uploaded files, or an optional GitHub repository. Git commits and pull requests are optional outputs, not prerequisites.

## What Entry Agents is

Entry Agents, also known as Entry or Entry Agents AI, (entry-agents.dev) is a cloud AI coding workspace. Each session can begin empty, contain uploaded files, or connect to a GitHub repository. The agent can explore, research, edit, run commands, build applications, verify layouts over HTTPS port previews, run parallel Team Wave refactors, and optionally deliver work through GitHub.

Key properties:

- Agents run in the cloud, with isolated Ubuntu 24.04 Linux workspaces available for tasks that need them. Text-only questions can run without starting a VM. Sessions start from any desktop or mobile browser after signing in with Vercel, Google, or GitHub.
- Builders can run multiple independent repositories in parallel (up to 3 concurrent VMs on Builder, up to 6 VMs / 8 vCPUs on Scale), with opt-in 2 vCPU / 8 GB and 4 vCPU / 16 GB VM sizes per project on Scale.
- Durable server-checkpointed turns continue running even when you close your laptop or reload the page (up to 24 hours on Scale), with live voice dictation, context-window compaction (/compact), and automatic workspace snapshots.
- Work ships through normal Git: branches, commits, diffs, and pull requests.

## How a session works

1. Sign in and create a session from a blank Workspace, uploaded files, or a connected GitHub repository.
2. Describe the task in chat (text or live voice). Ordinary text questions can run without a workspace.
3. When workspace tools are needed, Entry provisions or resumes a private Linux workspace and can restore a compatible saved snapshot. Repository checkout requires a connected repository. Agents can edit files, run commands and tests, and open HTTPS port previews when the task needs them.
4. Review diffs line-by-line, comment on changes, or fork a turn to test an alternate approach.
5. When ready, commit, push, or open a pull request. To create PRs directly on external upstream repositories, users can store a GITHUB_PAT secret locked to api.github.com in Settings → Secrets.

## Pricing and credits

Each paid one-time pass grants credit equal to its price; model credit value varies by model and plan, with cloud Linux workspace hours included and no automatic renewal. Monthly passes last one UTC calendar month from confirmed payment. A new pass replaces any existing pass period and unused pass credit; purchased Extra Credits are kept. Payments support USD cards and Naira bank transfer, local card, or USSD. Cloud workspaces and models share one balance: extra VM hours past your included allowance draw from your existing credit balance ($0.12/hr on 1 vCPU / 4 GB, $0.24/hr on 2 vCPU / 8 GB, $0.48/hr on 4 vCPU / 16 GB). Never-expiring Extra Credits ($5 / $20) can be added anytime on paid plans.

- **Free ($0):** $0.50 starter credit, 5 prompts/day, starter models (see ${SITE_URL}/model), 1 shared VM (1 vCPU / 4 GB / 100 GB), 2 vCPU-hrs included VM compute, 30 min background runs, 7-day workspace snapshots.
- **Sprint ($1.50/7d or $4/month):** $1.50 (7-day) or $4 (monthly) model credit + active Flash stretch deals, all live gateway models (see ${SITE_URL}/model), 1 shared VM (1 vCPU / 4 GB / 100 GB), 6 vCPU-hrs (7-day) or 12 vCPU-hrs (monthly) VM included + balance-backed extra hours, 4h background runs, 7-day (7d) or 14-day (monthly pass) snapshots.
- **Builder ($3.50/7d or $10/month):** $3.50 (7-day) or $10 (monthly) model credit + active Flash stretch deals, all live gateway models (see ${SITE_URL}/model), 3 concurrent cloud Linux VMs (1 vCPU / 4 GB / 100 GB), 10 vCPU-hrs (7-day) or 20 vCPU-hrs (monthly) VM included + balance-backed extra hours, 16h background runs, 14-day snapshots.
- **Scale ($8/7d or $25/month):** $8 (7-day) or $25 (monthly) model credit + active Flash stretch deals, all live gateway models (see ${SITE_URL}/model), 6 concurrent cloud Linux VMs (8 vCPUs total) with opt-in 2 vCPU / 8 GB and 4 vCPU / 16 GB sizes per project, 20 vCPU-hrs (7-day) or 60 vCPU-hrs (monthly) VM included + balance-backed extra hours, 24h background runs, 30-day snapshots.

Current plans and checkout are at ${SITE_URL}/pricing. Side-by-side comparison against other cloud coding agents is at ${SITE_URL}/compare. Current model prices and context windows are at ${SITE_URL}/model.

## Public pages

- [Entry Agents](${SITE_URL}/): Product overview and sign-in.
- [Builder guide](${SITE_URL}/guide): Quickstart paths, copy-ready prompt recipes, workspace controls, compute sizing, and turn-saving habits.
- [Architecture](${SITE_URL}/ai-coding-agent): Cloud workspace vs local IDE copilot comparison, turn execution lifecycle, and isolation boundaries.
- [Pricing](${SITE_URL}/pricing): One-time 7-day and monthly passes (credit-backed, no auto-renew).
- [Compare](${SITE_URL}/compare): Honest side-by-side comparison vs. OpenCode, Cursor, Claude Code, Replit, and Devin.
- [Models](${SITE_URL}/model): Supported models, prices, and context windows.
- [About](${SITE_URL}/about): Why Entry Agents exists and engineering commitments.
- [Privacy Policy](${SITE_URL}/privacy): Data isolation, OAuth permissions, and billing practices.
- [Terms of Service](${SITE_URL}/terms): Terms governing workspace access, credits, and acceptable use.
- [Sign in](${SITE_URL}/login): Sign in with Vercel, Google, or GitHub.

## References

- [llms.txt standard](https://llmstxt.org/): the convention this file and ${SITE_URL}/llms.txt follow.
- [Schema.org](https://schema.org/): the vocabulary used by this site's structured data.
- [Model prices and context windows](${SITE_URL}/model): current model choices, prices, and context windows.
- [Pricing](${SITE_URL}/pricing): one-time 7-day and monthly passes and included VM/credit details.
- [Compare](${SITE_URL}/compare): cloud coding agent comparison.

Canonical site: ${SITE_URL}
`;

export function GET() {
  return new Response(content, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}
