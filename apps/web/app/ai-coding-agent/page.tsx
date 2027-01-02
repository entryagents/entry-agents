import { CloudBackdrop } from "@/components/cloud-backdrop";
import type { Metadata } from "next";
import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { LandingFooter } from "@/components/landing/footer";
import { LandingNav } from "@/components/landing/nav";
import { SITE_URL } from "@/lib/site";

const title = "AI Coding Agent Architecture";
const description =
  "How Entry Agents differs from local IDE copilots: execution lifecycle, isolated Linux VMs, background runs, and credential boundaries.";

export const metadata: Metadata = {
  title,
  description,
  alternates: {
    canonical: "/ai-coding-agent",
  },
  openGraph: {
    url: "/ai-coding-agent",
    title: "Entry Agents — AI coding agent architecture and isolation",
    description,
  },
  twitter: {
    title: "Entry Agents — AI coding agent architecture and isolation",
    description,
  },
};

const structuredData = {
  "@context": "https://schema.org",
  "@type": "TechArticle",
  headline: "Entry Agents — AI coding agent architecture",
  description,
  url: `${SITE_URL}/ai-coding-agent`,
  about: {
    "@type": "SoftwareApplication",
    name: "Entry Agents",
    applicationCategory: "DeveloperApplication",
  },
};

const COMPARISON_ROWS = [
  {
    dimension: "Where code runs",
    localCopilot: "Shares your laptop CPU, local ports, and dirty working tree",
    entryCloud:
      "Isolated Ubuntu 24.04 VMs (1 vCPU / 4 GB / 100 GB disk by default), up to 3 concurrent VMs on Builder or 6 VMs / 8 vCPUs on Scale (with opt-in 2 vCPU / 8 GB and 4 vCPU / 16 GB sizes)",
  },
  {
    dimension: "Closing your laptop",
    localCopilot: "Kills the active turn, shell command, and dev server",
    entryCloud:
      "Server-checkpointed workflow runs up to 24 hours in the background and reconciles messages, tool timers, and diffs across devices",
  },
  {
    dimension: "Parallel changes",
    localCopilot: "Sequential edits fighting over one local filesystem",
    entryCloud: "Parallel builders coordinate changes to reduce conflicts",
  },
  {
    dimension: "Live previews",
    localCopilot:
      "Localhost only — requires manual tunneling to share or check on mobile",
    entryCloud:
      "Built-in HTTPS port proxy inside the workspace for instant desktop and mobile verification",
  },
  {
    dimension: "Onboarding setup",
    localCopilot:
      "Install Node, Python, databases, and repo dependencies manually",
    entryCloud:
      "Zero local setup — open from any browser, start blank or attach a GitHub repo",
  },
] as const;

const EXECUTION_STAGES = [
  {
    name: "Workspace on demand",
    detail:
      "Entry starts or resumes a workspace when your task needs workspace tools. A compatible snapshot can restore saved files; repository checkout requires a connected repository.",
  },
  {
    name: "Fast edits & parallel tasks",
    detail:
      "Quick fixes run in a single pass, while larger multi-file features coordinate changes cleanly without stepping on each other.",
  },
  {
    name: "Background continuity",
    detail:
      "Runs can continue while your device is offline, subject to your plan and available credits. Review progress and changes when you reconnect.",
  },
  {
    name: "Diff review & delivery",
    detail:
      "Review file diffs, check results, and available preview URLs. Git commits, branch pushes, and pull requests stay explicit and optional.",
  },
] as const;

const BOUNDARIES = [
  {
    title: "Isolated workspaces",
    body: "Cloud workspaces run in private Linux VMs isolated from other users. Compatible sessions can share a workspace, subject to plan limits.",
  },
  {
    title: "Safe GitHub access",
    body: "GitHub permissions are scoped to the repositories you connect, and credentials are never written into your project files or logs.",
  },
  {
    title: "Protected secrets",
    body: "API keys you save in Settings are injected only when your code needs them and are never printed in chat output.",
  },
  {
    title: "Automatic snapshots",
    body: "Workspace snapshots have 7 to 30 days of plan-dependent retention. Available compatible snapshots can restore saved files when a workspace is needed.",
  },
] as const;

export default function AiCodingAgentPage() {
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

        <p className="font-mono text-xs text-(--l-fg-3)">Architecture</p>
        <h1 className="mt-3 max-w-3xl font-display text-balance text-3xl font-semibold leading-[1.04] tracking-[-0.035em] sm:text-5xl">
          How Entry runs coding agents in the cloud
        </h1>
        <p className="mt-4 max-w-[64ch] text-pretty text-base leading-relaxed text-(--l-fg-2) sm:text-lg">
          A technical look at how cloud workspaces compare to local IDE
          copilots, how a turn executes end to end, and how cloud workspaces are
          isolated.
        </p>

        {/* Cloud Agent vs Local IDE Copilot Comparison */}
        <section className="mt-14 border-t border-(--l-border) pt-12">
          <h2 className="font-display text-2xl font-semibold tracking-[-0.025em] sm:text-3xl">
            Cloud workspace vs local IDE copilot
          </h2>
          <div className="mt-6 overflow-x-auto rounded-2xl border border-(--l-border) bg-(--l-surface)">
            <table className="w-full min-w-[600px] border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-(--l-border) text-xs text-(--l-fg-3)">
                  <th className="w-[22%] px-5 py-3.5 font-medium">Dimension</th>
                  <th className="w-[38%] px-5 py-3.5 font-medium">
                    Local IDE copilot
                  </th>
                  <th className="w-[40%] px-5 py-3.5 font-medium text-(--l-fg)">
                    Entry cloud agent
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-(--l-border)">
                {COMPARISON_ROWS.map((row) => (
                  <tr key={row.dimension}>
                    <td className="px-5 py-4 align-top text-xs font-semibold text-(--l-fg) sm:text-sm">
                      {row.dimension}
                    </td>
                    <td className="px-5 py-4 align-top text-xs leading-relaxed text-(--l-fg-3) sm:text-sm">
                      {row.localCopilot}
                    </td>
                    <td className="bg-(--l-panel) px-5 py-4 align-top text-xs leading-relaxed text-(--l-fg) sm:text-sm">
                      {row.entryCloud}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* Turn Execution Lifecycle */}
        <section className="mt-16 border-t border-(--l-border) pt-12">
          <h2 className="font-display text-2xl font-semibold tracking-[-0.025em] sm:text-3xl">
            Turn execution lifecycle
          </h2>
          <div className="mt-6 overflow-hidden rounded-2xl border border-(--l-border) bg-(--l-surface)">
            <dl className="divide-y divide-(--l-border)">
              {EXECUTION_STAGES.map((stage) => (
                <div
                  key={stage.name}
                  className="grid gap-2 px-5 py-5 sm:grid-cols-[220px_1fr] sm:gap-6 sm:px-6"
                >
                  <dt className="text-sm font-semibold text-(--l-fg)">
                    {stage.name}
                  </dt>
                  <dd className="text-xs leading-relaxed text-(--l-fg-2) sm:text-sm">
                    {stage.detail}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        </section>

        {/* Isolation & Security Boundaries */}
        <section className="mt-16 border-t border-(--l-border) pt-12">
          <h2 className="font-display text-2xl font-semibold tracking-[-0.025em] sm:text-3xl">
            Isolation &amp; credential boundaries
          </h2>
          <div className="mt-6 grid gap-4 sm:grid-cols-2">
            {BOUNDARIES.map((item) => (
              <div
                key={item.title}
                className="rounded-xl border border-(--l-border) bg-(--l-surface) p-5"
              >
                <h3 className="text-sm font-semibold text-(--l-fg)">
                  {item.title}
                </h3>
                <p className="mt-2 text-xs leading-relaxed text-(--l-fg-2) sm:text-[13px]">
                  {item.body}
                </p>
              </div>
            ))}
          </div>
        </section>

        <section className="mt-16 flex justify-end border-t border-(--l-border) pt-10">
          <Link
            href="/login"
            className="inline-flex h-10 items-center gap-2 rounded-xl bg-(--l-btn-bg) px-4 text-xs font-medium text-(--l-btn-fg) transition-[opacity,transform] duration-150 hover:opacity-90 active:scale-[0.98]"
          >
            <span>Launch a workspace</span>
            <ArrowRight className="size-3.5" strokeWidth={1.5} />
          </Link>
        </section>
      </main>
      <LandingFooter />
    </div>
  );
}
