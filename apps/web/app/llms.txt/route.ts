import { SITE_URL } from "@/lib/site";

const content = `# Entry Agents (also known as Entry)

> Entry Agents is an AI coding workspace for people who want to build software from an idea, uploaded files, or an optional GitHub repository. Git delivery is optional.

## Full context

Entry Agents, also known as Entry, helps you build software by describing what you want in plain language (by text or live voice dictation). Start with a blank Workspace, uploaded files, or an optional GitHub repository. The agent can research, edit files, run commands, build applications, test results, preview live ports, and explain its work. Git branches, commits, and pull requests are optional ways to deliver the result.

Key facts:

- Coding work runs in private Ubuntu 24.04 Linux cloud workspaces (1 vCPU / 4 GB / 100 GB default, with opt-in 2 vCPU / 8 GB and 4 vCPU / 16 GB sizes on Scale). Compatible sessions may share a workspace. Free and Sprint have 1 shared VM, Builder supports up to 3 concurrent VMs, and Scale supports up to 6 (8 vCPUs total).
- Plans are one-time 7-day ($1.50 Sprint, $3.50 Builder, $8 Scale) or monthly ($4 Sprint, $10 Builder, $25 Scale) passes with no auto-renew (payable in USD or via Naira bank transfer, local card, or USSD), plus Free ($0) and never-expiring Extra Credits. Monthly passes last one UTC calendar month from confirmed payment. A new pass replaces any existing pass period and unused pass credit; purchased Extra Credits are kept. Each pass grants credit equal to its price; model credit value varies by model and plan, with cloud workspace hours included and extra VM hours drawing from your balance ($0.12/hr on 1x4 · $0.24/hr on 2x8 · $0.48/hr on 4x16).
- Current model prices and context windows are published at ${SITE_URL}/model.
- Durable server workflows run up to 24 hours in the background with automatic workspace snapshots (7 to 30 days).

The extended version of this file, including full plan details and capabilities, is at ${SITE_URL}/llms-full.txt.

## Public pages

- [Entry Agents](${SITE_URL}/): Product overview and sign-in.
- [Builder guide](${SITE_URL}/guide): Hands-on playbook with quickstart paths, copy-ready prompt recipes, workspace controls, compute sizing, and turn-saving habits.
- [Architecture](${SITE_URL}/ai-coding-agent): Cloud workspace vs local IDE copilot comparison, turn execution lifecycle, and VM/credential isolation boundaries.
- [Pricing](${SITE_URL}/pricing): Weekly and monthly plans for Entry Agents.
- [Compare](${SITE_URL}/compare): Honest side-by-side comparison of Entry Agents vs. OpenCode, Cursor, Claude Code, Replit, and Devin.
- [Models](${SITE_URL}/model): Supported model prices and context windows.
- [About](${SITE_URL}/about): Why Entry Agents exists and core engineering commitments.
- [Privacy Policy](${SITE_URL}/privacy): Account, workspace, integration, and billing data practices.
- [Terms of Service](${SITE_URL}/terms): Workspace access, credits, code ownership, and acceptable use.

## Product capabilities

- Autonomous coding agents, Team Wave parallel refactors, and live voice dictation.
- Isolated Ubuntu 24.04 cloud workspaces (1 vCPU / 4 GB / 100 GB persistent disk under /home/boxd) with HTTPS port previews, workspace snapshots, and opt-in 2 vCPU / 8 GB and 4 vCPU / 16 GB compute on Scale.
- Optional Git branches, commits, and pull requests (plus GITHUB_PAT secret support for external upstream repos).
- Durable, resumable agent workflows with background runs up to 24 hours.

Canonical site: ${SITE_URL}
`;

export function GET() {
  return new Response(content, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}
