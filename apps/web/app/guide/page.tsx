import { CloudBackdrop } from "@/components/cloud-backdrop";
import type { Metadata } from "next";
import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { LandingFooter } from "@/components/landing/footer";
import { LandingNav } from "@/components/landing/nav";
import { SITE_URL } from "@/lib/site";
import { GuideJumpNav, type GuideJumpSection } from "./guide-jump-nav";
import { PromptRecipeCard } from "./prompt-recipe-card";

const title = "Entry Agents Builder Guide";
const description =
  "Hands-on playbook for shipping software in Entry Agents: quickstart paths, copy-ready prompt recipes, cloud workspace controls, compute sizing, secrets, and turn-saving habits.";

export const metadata: Metadata = {
  title,
  description,
  keywords: [
    "Entry Agents guide",
    "AI coding agent prompts",
    "Team Wave workflow",
    "cloud Linux coding workspace",
    "how to use Entry Agents",
  ],
  alternates: { canonical: "/guide" },
  openGraph: { url: "/guide", title, description },
  twitter: { title, description },
};

const structuredData = {
  "@context": "https://schema.org",
  "@type": "HowTo",
  name: title,
  description,
  url: `${SITE_URL}/guide`,
  totalTime: "PT5M",
  step: [
    {
      "@type": "HowToStep",
      name: "Open a workspace",
      text: "Sign in at /login and start from a blank workspace, uploaded files, or a GitHub repository.",
    },
    {
      "@type": "HowToStep",
      name: "Give a verifiable prompt",
      text: "State the outcome, target routes or files, boundaries not to break, and the check command Entry should run.",
    },
    {
      "@type": "HowToStep",
      name: "Inspect diffs and live preview",
      text: "Review line-by-line changes in the Diff tab, test the live port preview, then commit or open a PR.",
    },
  ],
};

const GUIDE_SECTIONS: readonly GuideJumpSection[] = [
  { id: "quickstart", label: "First 2 minutes" },
  { id: "recipes", label: "Prompt recipes" },
  { id: "controls", label: "Workspace controls" },
  { id: "compute", label: "Workspaces & credits" },
  { id: "habits", label: "Turn-saving habits" },
];

const QUICKSTART_MODES = [
  {
    title: "Start from zero",
    steps:
      "Open Chats → New chat → Blank workspace. Describe the app you want, let Entry scaffold and run the dev server, and inspect the live preview URL directly.",
  },
  {
    title: "Bring a GitHub repo",
    steps:
      "Connect GitHub in Settings → Accounts, then pick your repository when starting a session. Entry can check out a branch for workspace tasks and help verify changes before a PR.",
  },
  {
    title: "Upload specs or dictate",
    steps:
      "Drop screenshots, CSVs, or zip archives into the composer, or use live voice dictation right from the mic button to describe changes hands-free.",
  },
] as const;

const PROMPT_RECIPES = [
  {
    title: "Build a feature with responsive proof",
    whenToUse: "Starting a new screen, flow, or standalone app",
    prompt: `Build a mobile-first invoice tracker with line-item math, paid/pending filters, and a print view.
Check 375px and 1440px viewports in headless Chrome with zero horizontal overflow, and run typecheck before finishing.`,
  },
  {
    title: "Run a parallel Team Wave refactor",
    whenToUse: "Changes spanning schema, API routes, and UI components",
    prompt: `Use a Team Wave to add webhook signature verification end to end:
Scout existing webhook handlers and lock shared payload schema types first.
Update route validation and database migration in disjoint files in parallel.
Run unit tests and summarize every changed file.`,
  },
  {
    title: "Reproduce and fix a bug with regression coverage",
    whenToUse: "Tracking down a broken form, API 500, or flaky state bug",
    prompt: `Submitting the settings form drops custom headers after page refresh.
Reproduce the bug first, trace the network and server handler, apply the minimal fix, and add a test confirming persistence.`,
  },
  {
    title: "Resolve PR review threads",
    whenToUse: "Iterating on an open GitHub pull request",
    prompt: `Read every unresolved review comment on PR #142 and apply the requested fixes without changing unrelated behavior.
Run pnpm check and tests in the workspace, then push clean commits to the same branch.`,
  },
] as const;

const WORKSPACE_CONTROLS = [
  {
    control: "Diff & review tab",
    purpose:
      "Inspect every added and deleted line per file, comment on specific lines, and verify checks before committing or pushing.",
  },
  {
    control: "Live port preview",
    purpose:
      "Open running dev servers inside the workspace over HTTPS to verify desktop and mobile layouts without local tunneling.",
  },
  {
    control: "Compute spec toggle",
    purpose:
      "Workspaces default to 1 vCPU / 4 GB (100 GB disk). On Scale, switch to 2 vCPU / 8 GB or 4 vCPU / 16 GB per project directly from the workspace header with optional Snapshot & Restart Now.",
  },
  {
    control: "Context bar & /compact",
    purpose:
      "Inspect live context-window usage right in the composer and run /compact anytime to summarize older turns without resetting your workspace files.",
  },
  {
    control: "Live voice input",
    purpose:
      "Click the microphone in the composer for real-time speech-to-text streaming as you speak.",
  },
  {
    control: "Model, deals & effort picker",
    purpose:
      "Switch models and reasoning depth mid-chat, use Smart Auto-Route or active Flash stretch deals to extend your balance, or check current pricing on the Models page.",
  },
  {
    control: "Fork turn",
    purpose:
      "Branch a conversation at any past assistant reply to test an alternative architecture without losing your current thread.",
  },
  {
    control: "Secrets & external GitHub PRs",
    purpose:
      "Store private API keys once under Settings → Secrets ($KEY_NAME). Entry's GitHub App pushes directly to your repos and forks; to open PRs on external upstream repos, add a GITHUB_PAT secret locked to api.github.com.",
  },
  {
    control: "Custom MCP servers & skills",
    purpose:
      "Attach remote HTTP/SSE or sandbox stdio endpoints in Settings → MCP Servers, and manage reusable workspace skills in Settings → Skills.",
  },
] as const;

const WORKSPACE_BILLING_BASICS = [
  {
    title: "One balance for models and workspaces",
    body: "Every paid plan grants credit equal to its price. Model credit value varies by model and plan, with cloud Linux VM hours included. If you use more VM hours than your plan includes, extra compute draws from your existing balance at $0.12/hr (1x4) · $0.24/hr (2x8) · $0.48/hr (4x16).",
  },
  {
    title: "Parallel VMs across projects",
    body: "Run up to 3 concurrent cloud Linux VMs on Builder or 6 on Scale across separate repositories. Compatible chats in the same project can reuse a workspace, subject to your plan and workspace availability.",
  },
  {
    title: "Durable background runs & snapshots",
    body: "Long installs, builds, and test suites keep running on server checkpoints for up to 4h (Sprint), 16h (Builder), or 24h (Scale). Workspace snapshots have plan-dependent retention (up to 30 days on Scale). Check the latest saved state in the workspace before relying on a backup.",
  },
  {
    title: "Model credit pacing",
    body: "Paid passes have 5-hour, 7-day and pass-wide usage caps. View the actual caps for each plan on Pricing and your remaining credit and reset timestamps in Settings → Billing.",
  },
  {
    title: "One-time passes & Extra Credits",
    body: "Start with a 7-day pass ($1.50 Sprint, $3.50 Builder, $8 Scale) or choose a calendar-month pass ($4, $10, $25). Savings vary by plan. Passes do not auto-renew, and unused included model credit expires at the end of the pass. Add never-expiring Extra Credits anytime from Settings → Billing.",
  },
] as const;

const HABITS = [
  {
    title: "Name the verification command in your prompt",
    body: "Telling Entry to run typecheck, bun test, or a headless browser check catches regressions inside the same turn instead of after you open the PR.",
  },
  {
    title: "Attach screenshots for UI tweaks",
    body: "One pasted screenshot communicates layout bugs faster than three paragraphs of CSS description.",
  },
  {
    title: "Tune reasoning effort & models per task",
    body: "Raise reasoning effort for debugging and multi-file edits, then switch to Flash models for fast passes. Compare live rates on Models.",
  },
  {
    title: "Close the tab on long runs",
    body: "Long test suites and migrations keep running on server checkpoints. Check back from desktop or mobile when you are ready to review the diff.",
  },
] as const;

function Section({
  id,
  title: heading,
  children,
}: {
  readonly id: string;
  readonly title: string;
  readonly children: React.ReactNode;
}) {
  return (
    <section
      id={id}
      className="scroll-mt-24 border-t border-(--l-border) pt-12"
    >
      <h2 className="font-display text-2xl font-semibold tracking-[-0.025em] sm:text-3xl">
        {heading}
      </h2>
      <div className="mt-6 space-y-5 text-sm leading-relaxed text-(--l-fg-2) sm:text-base">
        {children}
      </div>
    </section>
  );
}

export default function GuidePage() {
  return (
    <div className="landing relative min-h-dvh overflow-x-clip bg-(--l-bg) text-(--l-fg)">
      <CloudBackdrop />
      <LandingNav showSignIn />
      <main className="relative z-10 mx-auto max-w-[1040px] px-4 pb-24 pt-24 sm:px-6 sm:pt-32 md:pt-36">
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify(structuredData).replace(/</g, "\\u003c"),
          }}
        />
        <p className="font-mono text-xs text-(--l-fg-3)">Playbook</p>
        <h1 className="mt-3 max-w-3xl font-display text-balance text-3xl font-semibold leading-[1.04] tracking-[-0.035em] sm:text-5xl">
          Entry Agents builder guide
        </h1>
        <p className="mt-4 max-w-[62ch] text-pretty text-base leading-relaxed text-(--l-fg-2) sm:text-lg">
          A practical reference for going from first prompt to verified branch —
          copyable prompt recipes, workspace controls, cloud compute sizing, and
          habits that get more out of every turn.
        </p>

        <GuideJumpNav sections={GUIDE_SECTIONS} />

        <div className="mt-12 space-y-14">
          <Section id="quickstart" title="First two minutes">
            <p>
              Sign in at{" "}
              <Link
                href="/login"
                className="font-medium text-(--l-fg) underline decoration-(--l-border) underline-offset-4 hover:decoration-(--l-fg)"
              >
                /login
              </Link>{" "}
              with Vercel, GitHub, or Google, then pick whichever starting path
              matches your task:
            </p>
            <div className="overflow-hidden rounded-xl border border-(--l-border) bg-(--l-surface)">
              <div className="grid divide-y divide-(--l-border) md:grid-cols-3 md:divide-x md:divide-y-0">
                {QUICKSTART_MODES.map((mode) => (
                  <div key={mode.title} className="p-5">
                    <h3 className="text-sm font-semibold text-(--l-fg)">
                      {mode.title}
                    </h3>
                    <p className="mt-2 text-xs leading-relaxed text-(--l-fg-2) sm:text-[13px]">
                      {mode.steps}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          </Section>

          <Section id="recipes" title="Copy-ready prompt recipes">
            <p>
              Prompts that specify the target outcome, boundaries, and proof
              checks finish in fewer turns. Copy and adapt any pattern below:
            </p>
            <div className="space-y-4">
              {PROMPT_RECIPES.map((recipe) => (
                <PromptRecipeCard key={recipe.title} {...recipe} />
              ))}
            </div>
          </Section>

          <Section id="controls" title="Workspace controls & secrets">
            <div className="overflow-hidden rounded-xl border border-(--l-border) bg-(--l-surface)">
              <dl className="divide-y divide-(--l-border)">
                {WORKSPACE_CONTROLS.map((item) => (
                  <div
                    key={item.control}
                    className="grid gap-1.5 px-4 py-3.5 sm:grid-cols-[220px_1fr] sm:gap-6 sm:px-5"
                  >
                    <dt className="text-xs font-semibold text-(--l-fg) sm:text-sm">
                      {item.control}
                    </dt>
                    <dd className="text-xs leading-relaxed text-(--l-fg-2) sm:text-sm">
                      {item.purpose}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          </Section>

          <Section id="compute" title="Workspaces, compute & credits">
            <p>
              See live limits on{" "}
              <Link
                href="/pricing"
                className="font-medium text-(--l-fg) underline decoration-(--l-border) underline-offset-4 hover:decoration-(--l-fg)"
              >
                Pricing
              </Link>{" "}
              or side-by-side differences on{" "}
              <Link
                href="/compare"
                className="font-medium text-(--l-fg) underline decoration-(--l-border) underline-offset-4 hover:decoration-(--l-fg)"
              >
                Compare
              </Link>
              .
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              {WORKSPACE_BILLING_BASICS.map((item) => (
                <div
                  key={item.title}
                  className="rounded-xl border border-(--l-border) bg-(--l-surface) p-5"
                >
                  <h3 className="text-sm font-semibold text-(--l-fg)">
                    {item.title}
                  </h3>
                  <p className="mt-1.5 text-xs leading-relaxed text-(--l-fg-2) sm:text-[13px]">
                    {item.body}
                  </p>
                </div>
              ))}
            </div>
          </Section>

          <Section id="habits" title="Habits that save turns">
            <div className="grid gap-4 sm:grid-cols-2">
              {HABITS.map((habit) => (
                <div
                  key={habit.title}
                  className="rounded-xl border border-(--l-border) bg-(--l-surface) p-5"
                >
                  <h3 className="text-sm font-semibold text-(--l-fg)">
                    {habit.title}
                  </h3>
                  <p className="mt-1.5 text-xs leading-relaxed text-(--l-fg-2) sm:text-[13px]">
                    {habit.body}
                  </p>
                </div>
              ))}
            </div>
          </Section>
        </div>

        <section className="mt-16 flex flex-col items-start justify-between gap-4 rounded-2xl border border-(--l-border) bg-(--l-surface) p-6 sm:flex-row sm:items-center sm:p-8">
          <div>
            <h2 className="font-display text-xl font-semibold tracking-tight text-(--l-fg)">
              Open your first workspace
            </h2>
            <p className="mt-1 text-sm text-(--l-fg-2)">
              Start free with a blank Ubuntu VM or connect an existing GitHub
              repo.
            </p>
          </div>
          <div className="flex flex-wrap gap-3">
            <Link
              href="/login"
              className="inline-flex h-10 items-center gap-2 rounded-xl bg-(--l-btn-bg) px-4 text-xs font-medium text-(--l-btn-fg) transition-[opacity,transform] duration-150 hover:opacity-90 active:scale-[0.98]"
            >
              <span>Start building</span>
              <ArrowRight className="size-3.5" strokeWidth={1.5} />
            </Link>
            <Link
              href="/chats"
              className="inline-flex h-10 items-center rounded-xl border border-(--l-border) bg-(--l-surface-2) px-4 text-xs font-medium text-(--l-fg-2) transition-colors hover:text-(--l-fg)"
            >
              Open chats
            </Link>
          </div>
        </section>
      </main>
      <LandingFooter />
    </div>
  );
}
