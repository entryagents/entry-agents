# Entry Automations & Autonomous PR Review — Architecture & Product Design

> **Status:** Proposed Design  
> **Target:** Entry Agents (`apps/web`, `packages/agent`, `packages/sandbox`)  
> **Core Thesis:** One durable background engine powering both **Scheduled/Event Automations** (for developers and non-developers) and **Real-Environment PR Reviews** (every PR tested and verified inside a real Boxd Linux VM, not just a static diff).

---

## 1. Why Build This Now

Most AI coding tools still require a human sitting in a chat window babysitting every turn. Meanwhile:

- **Diff-only PR reviewers** (CodeRabbit, Greptile, Copilot Review) read text diffs without executing code. They miss broken builds, type errors, runtime regressions, and flaky tests, while flooding PRs with low-signal style nitpicks.
- **Traditional workflow tools** (Zapier, Make, n8n) break down as soon as a task requires reasoning, browsing, writing code, or running real CLI tools.
- **CI/CD scripts** (GitHub Actions) require YAML engineering and cannot reason about *why* something failed or open a fix PR.

**Entry Agents already has every primitive needed to leapfrog all three:**

1. **Durable execution** via Vercel Workflow DevKit (`apps/web/app/workflows/chat.ts`) supporting long background runs (`30m` / `4h` / `16h` / `24h`).
2. **Real Linux sandboxes** via Boxd (`1x4`, `2x8`, `4x16`) with Cloudflare R2 workspace snapshots (~1.7s hydration) and `isolated: true` networking.
3. **Zero-boot `virtual_bash`** for lightweight/read-only triage at `$0` sandbox cost.
4. **Unified wallet & cost guardrails** (`apps/web/lib/billing/credit-ledger.ts`, `credit-reservation.ts`, included vCPU-hours + overflow).
5. **Existing GitHub App webhook** (`apps/web/app/api/github/webhook/route.ts`) and **GitHub Repo Hub** (`apps/web/app/github/[owner]/[repo]`).

---

## 2. Core Design Principle: One Engine, Two Triggers

Instead of building two separate agent runtimes, **Automations** and **PR Reviews** share the exact same execution pipeline. Every automation run or PR review creates a normal Entry `session` + `chat`, meaning:

- Users can **watch any live run** in real time in the existing chat UI.
- Users can **reply to any finished run** to follow up, ask questions, or tell Entry to fix what it found.
- All existing billing, telemetry (`TTFT`, `tok/s`, cost), secret redaction, and sandbox lifecycle rules apply automatically with zero duplication.

```mermaid
flowchart LR
    subgraph Triggers
        CRON["Vercel Cron (1m)<br/>/api/cron/automations"]
        GH["GitHub App Webhook<br/>/api/github/webhook"]
        WH["Custom Webhook / Manual<br/>/api/automations/[id]/run"]
    end

    subgraph ControlPlane["Control Plane (Postgres + Drizzle)"]
        AUTO[("automations")]
        PRCFG[("pr_review_configs")]
        RUNS[("automation_runs /<br/>pr_review_runs")]
    end

    subgraph Engine["Durable Execution (Workflow DevKit)"]
        WF["runAutomationWorkflow /<br/>runPrReviewWorkflow"]
        BUDGET["Budget & Plan Guard<br/>(maxBudgetCentsPerRun)"]
        AGENT["openAgent (packages/agent)"]
    end

    subgraph Runtime["Compute & Delivery"]
        VB["virtual_bash<br/>(0s boot triage)"]
        BOXD["Boxd Linux VM + R2<br/>(real build/test/typecheck)"]
        OUT["Outputs:<br/>GitHub Check + Inline Review<br/>Entry Chat · Email · Telegram · PR"]
    end

    CRON --> AUTO --> RUNS --> WF
    GH --> PRCFG --> RUNS --> WF
    WH --> AUTO
    WF --> BUDGET --> AGENT
    AGENT --> VB
    AGENT --> BOXD
    AGENT --> OUT
```

---

## 3. Autonomous PR Review ("Every PR Reviewed in a Real Environment")

### 3.1 What Makes It Different

When a PR is opened or updated on a connected repo, Entry does **not** just send the git diff to an LLM. It runs a **3-stage verification pipeline**:

| Stage | Runtime | What Happens | Typical Time |
| :--- | :--- | :--- | :--- |
| **1. Fast Triage** | Host / GitHub API (`0` VM cost) | Verify webhook HMAC, check `pr_review_configs`, skip ignored paths/bots/drafts (if configured), deduplicate on `(repo, prNumber, headSha)`, post a pending GitHub Check Run (`Entry PR Review`). | `< 1s` |
| **2. Real Environment Verification** | Boxd VM hydrated from R2 snapshot | Checkout PR `headSha`, install dependencies (fast with R2 cache), execute the repo's real `typecheck`, `lint`, `test`, and `build` commands. Capture exact exit codes and failing output. | `10s – 90s` |
| **3. Grounded Review & Reporting** | `openAgent` (read-only by default) | Inspects the PR diff **alongside** real test/build results and surrounding codebase context (`sightline`, `grep`, `read`). Posts a single structured GitHub PR Review + inline diff comments + Check Run conclusion. | `15s – 45s` |

### 3.2 High-Signal, Zero-Noise Review Rules

To avoid the #1 complaint about AI PR bots (spammy, useless comments):

- **Hard cap of 8 inline comments** per review, ordered by severity (`Critical` -> `Bug` -> `Security` -> `Performance`).
- **No style/formatting nitpicks** — linters handle formatting; Entry only comments on logic bugs, broken edge cases, security issues, data loss risks, or failing checks.
- **Grounded evidence required** — every comment must cite either a failing command output from the Boxd VM or a concrete execution path in the codebase.
- **Clean re-reviews on new pushes** — when a developer pushes a new commit (`synchronize`), Entry minimizes/resolves its outdated summary comment and posts an updated review anchored to the new `headSha`.
- **1-Click "Fix in Entry"** — every review footer includes a deep link (`https://entry-agents.dev/chats?repo=owner/repo&branch=head&prompt=...`) that opens the exact PR context in Entry so the developer can ship the fix in one click.

### 3.3 Example PR Review Output

```markdown
### Entry PR Review — Verified in real environment

| Check | Status | Duration |
| :--- | :--- | :--- |
| Typecheck (`pnpm typecheck`) | Passed | 6.2s |
| Tests (`bun test`) | **Failed (1 failure)** | 11.4s |
| Lint (`pnpm check`) | Passed | 2.1s |

**1 blocking issue found:**
- `apps/web/lib/billing/credit-ledger.ts:142` — `deductOverflow` can leave `planBalanceCents` negative when two leases reconcile concurrently. Reproduced by `credit-ledger.test.ts > concurrent overflow`.

[Open full run in Entry](https://entry-agents.dev/chats/...) · [Fix in Entry](https://entry-agents.dev/chats?...)
```

---

## 4. Automations (For Both Developers & Non-Developers)

Automations let any user schedule or trigger **anything Entry can already do**—without writing YAML, cron expressions, or glue scripts.

### 4.1 Simple 3-Step Creation Flow

1. **What should Entry do?**
   - Plain-English prompt, or pick a 1-click starter template:
     - **Dev Templates:**
       - *Nightly Test & Fix*: Run test suite every night at 2 AM; if anything fails, open a draft PR with the fix.
       - *Dependency & Security Audit*: Every Monday, check outdated/vulnerable packages and open a clean upgrade PR.
       - *Release Notes Draft*: Every Friday at 4 PM, summarize merged PRs from the week into a changelog draft.
       - *Uptime & Smoke Check*: Every 6 hours, hit production URLs, verify key flows, and alert on Telegram/email if broken.
     - **Non-Dev Templates:**
       - *Morning Competitor & News Digest*: Every weekday at 8 AM, research 3 competitors/topics on the web and send a concise brief to email/Telegram.
       - *Weekly Metrics & Summary*: Every Monday at 9 AM, pull data from connected tools (GitHub, Google Docs/Sheets via plugins) and write an executive summary.
       - *Content & Research Monitor*: Daily web scan for mentions, launches, or pricing changes with a clean bulleted report.
2. **When should it run?**
   - Friendly presets: `Every day`, `Weekdays (Mon–Fri)`, `Weekly`, `Every 6 hours`, `On GitHub PR`, `On Webhook`, or `Manual`.
   - Automatic user timezone handling (stored as IANA timezone, e.g. `Africa/Lagos`, `America/Los_Angeles`, converted to UTC `nextRunAt`).
3. **Where & Safety Cap:**
   - Optional connected repository + branch (omit for non-dev / research automations that run at `$0` VM cost).
   - Delivery channel: `Entry Inbox` (always), plus optional `Telegram`, `Email`, `GitHub PR/Issue`, or `Webhook`.
   - Per-run spend cap (default `$0.50`, configurable) + auto-pause after 3 consecutive failures.

---

## 5. Database Schema (Drizzle / Postgres)

Add four focused tables to `apps/web/lib/db/schema.ts` (with a generated Drizzle migration via `pnpm --dir apps/web db:generate`):

### 5.1 `automations`
- `id`: `text` (PK, nanoid)
- `userId`: `text` (FK -> `users.id`, indexed)
- `name`: `text` (short human title)
- `prompt`: `text` (instructions for the agent)
- `triggerType`: `text` (`"schedule" | "webhook" | "manual"`)
- `scheduleCron`: `text` (nullable, e.g. `"0 8 * * 1-5"`)
- `timezone`: `text` (default `"UTC"`)
- `nextRunAt`: `timestamp` (nullable, indexed with `enabled` for fast cron polling)
- `lastRunAt`: `timestamp` (nullable)
- `repoFullName`: `text` (nullable, e.g. `"entryagents/entry-agents"`)
- `branch`: `text` (nullable)
- `modelId`: `text` (nullable; defaults to Smart Auto-Route)
- `requiresSandbox`: `boolean` (default `false`; non-dev research automations stay at `$0` VM cost)
- `sandboxSize`: `text` (default `"1x4"`)
- `maxBudgetCentsPerRun`: `integer` (default `50`)
- `notifyChannels`: `jsonb` (`Array<"in_app" | "email" | "telegram" | "webhook">`)
- `webhookSecretHash`: `text` (nullable, for `"webhook"` triggers)
- `consecutiveFailures`: `integer` (default `0`)
- `enabled`: `boolean` (default `true`)
- `createdAt` / `updatedAt`: `timestamp`

### 5.2 `automation_runs`
- `id`: `text` (PK)
- `automationId`: `text` (FK -> `automations.id`, indexed)
- `userId`: `text` (FK -> `users.id`, indexed)
- `sessionId`: `text` (nullable, FK -> `sessions.id`)
- `chatId`: `text` (nullable, FK -> `chats.id`)
- `status`: `text` (`"queued" | "running" | "completed" | "failed" | "skipped_budget" | "cancelled"`)
- `triggerSource`: `text` (`"cron" | "webhook" | "manual"`)
- `summary`: `text` (nullable, 1–2 line outcome shown in `/automations`)
- `costCents`: `integer` (default `0`)
- `sandboxSeconds`: `integer` (default `0`)
- `errorMessage`: `text` (nullable)
- `startedAt` / `finishedAt` / `createdAt`: `timestamp`

### 5.3 `pr_review_configs`
- `id`: `text` (PK)
- `userId`: `text` (FK -> `users.id`, indexed)
- `repoFullName`: `text` (unique per user/org, indexed)
- `enabled`: `boolean` (default `false`)
- `reviewDrafts`: `boolean` (default `false`)
- `runTypecheck`: `boolean` (default `true`)
- `runTests`: `boolean` (default `true`)
- `runBuild`: `boolean` (default `false`)
- `postInlineComments`: `boolean` (default `true`)
- `ignorePaths`: `jsonb` (`string[]`, e.g. `["*.lock", "docs/**"]`)
- `customInstructions`: `text` (nullable)
- `maxBudgetCentsPerReview`: `integer` (default `75`)
- `createdAt` / `updatedAt`: `timestamp`

### 5.4 `pr_review_runs`
- `id`: `text` (PK)
- `configId`: `text` (FK -> `pr_review_configs.id`, indexed)
- `repoFullName`: `text` (indexed)
- `prNumber`: `integer`
- `headSha`: `text` (unique composite index with `(repoFullName, prNumber, headSha)` for idempotency)
- `githubCheckRunId`: `text` (nullable)
- `githubReviewId`: `text` (nullable)
- `sessionId` / `chatId`: `text` (nullable)
- `status`: `text` (`"queued" | "running" | "completed" | "failed" | "skipped"`)
- `conclusion`: `text` (nullable: `"success" | "action_required" | "neutral"`)
- `findingsCount`: `integer` (default `0`)
- `costCents`: `integer` (default `0`)
- `createdAt` / `finishedAt`: `timestamp`

---

## 6. Dispatcher, Reliability & Cost Guardrails

### 6.1 Cron Dispatcher (`/api/cron/automations`)
- Runs every minute via Vercel Cron (protected by `CRON_SECRET`).
- Claims due rows atomically using Postgres `SELECT ... FROM automations WHERE enabled = true AND next_run_at <= NOW() FOR UPDATE SKIP LOCKED LIMIT 25`.
- Immediately computes and persists the next `next_run_at` before enqueuing the Workflow DevKit run so a slow run can never double-fire.
- If a run fails 3 times in a row, sets `enabled = false` and notifies the user so broken automations never silently drain credits.

### 6.2 Budget, Concurrency & Plan Limits

| Plan | Active Automations | Scheduled Runs | Autonomous PR Review | Max Sandbox Size |
| :--- | :--- | :--- | :--- | :--- |
| **Free** | `1` | Manual only | Manual ("Review PR" in chat) | `1x4` |
| **Sprint** | `3` | Daily / Weekly | Optional (uses wallet balance) | `1x4` |
| **Builder** | `10` | Hourly / Daily / Weekly | **Included** (auto on PR open/push) | `1x4` (up to 3 VMs) |
| **Scale** | `30` | Custom cron + Webhooks | **Included** (real env + Heavy VM) | `1x4` / `2x8` / `4x16` |

- **Never evict interactive work:** Background automation VMs are tagged `priority: "background"` so they yield to interactive user chats if a user is at their concurrent VM limit.
- **Hard per-run budget cap:** Enforced before every LLM step using `credit-reservation.ts`. If a run hits `maxBudgetCentsPerRun`, it stops cleanly, summarizes progress so far, and never overdraws.
- **Zero-balance gate:** If the user's wallet is `$0`, the run is recorded as `skipped_budget` without booting a Boxd VM.

### 6.3 Security
- **Webhook authenticity:** GitHub webhooks verified via `X-Hub-Signature-256` (HMAC-SHA256); custom automation webhooks verified via per-automation bearer secret (stored hashed).
- **Read-only PR reviews by default:** PR review runs strip mutating git push/merge tools (`github_cli` write ops) unless the user explicitly enables auto-fix commits.
- **Sandbox isolation:** Every Boxd VM runs with `isolated: true`, ephemeral `0700` `GIT_ASKPASS`, and full `SecretRedactor` scrubbing on logs and GitHub comments.

---

## 7. UI Design (Simple, Uncluttered, `unslop`-Compliant)

1. **`/automations` Page** (new sidebar link next to Projects & GitHub):
   - Clean single-column list of automations: name, schedule badge (`Weekdays · 8:00 AM`), repo/research tag, last run status dot + cost (`$0.04`), toggle switch, **Run now**, and **View last run** (opens the chat).
   - **`+ New automation`** modal with 2 tabs of starter templates (**Developer** / **Non-Developer**), plain-English prompt box, simple frequency picker, and spend cap.
2. **PR Review Toggle in `/github/[owner]/[repo]`**:
   - Single quiet card at the top of the Repo Hub:
     - Title: `Autonomous PR review`
     - Subtitle: `Every PR tested and reviewed in a real Boxd environment`
     - One primary toggle + 3 compact checkboxes (`Typecheck`, `Tests`, `Build`).
   - Clicking any reviewed PR opens the full Entry run or jumps directly to the GitHub PR.

---

## 8. Phased Implementation Plan

Shipped as 4 small, independently verifiable PRs:

1. **PR 1 — Automations Core & UI:**
   - Drizzle schema (`automations`, `automation_runs`) + migration.
   - `/api/automations` CRUD + `/api/automations/[id]/run` + `/api/cron/automations` dispatcher.
   - `runAutomationWorkflow` reusing `openAgent` + `chat` persistence.
   - `/automations` page + `+ New automation` modal with Dev & Non-Dev templates.
2. **PR 2 — Autonomous PR Review:**
   - Drizzle schema (`pr_review_configs`, `pr_review_runs`) + migration.
   - `pull_request` handler in `apps/web/app/api/github/webhook/route.ts`.
   - `runPrReviewWorkflow` (3-stage triage -> Boxd real env verification -> GitHub Check Run + inline PR Review).
   - Repo Hub toggle card in `/github/[owner]/[repo]`.
3. **PR 3 — Delivery Channels & 1-Click Fix:**
   - Telegram & Email summary delivery for completed automation runs.
   - Webhook trigger endpoint (`/api/webhooks/automations/[id]`) with secret verification.
   - 1-click **Fix in Entry** deep link from PR reviews.
4. **PR 4 — Marketing & Onboarding:**
   - Dedicated Automations & Real-Environment PR Review sections on the landing page (`/`) and `/compare`.
