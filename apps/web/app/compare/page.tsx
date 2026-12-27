import { ArrowRight, Check } from "lucide-react";
import { CloudBackdrop } from "@/components/cloud-backdrop";
import type { Metadata } from "next";
import Link from "next/link";
import { LandingFooter } from "@/components/landing/footer";
import { LandingNav } from "@/components/landing/nav";
import { SITE_URL } from "@/lib/site";

export const metadata: Metadata = {
  title: "Compare Entry Agents",
  description:
    "Honest side-by-side comparison of Entry Agents against OpenCode, Cursor, Claude Code, Replit, and Devin across pricing, cloud VMs, offline durability, and local payment support.",
  alternates: {
    canonical: "/compare",
  },
  openGraph: {
    url: `${SITE_URL}/compare`,
    title:
      "Compare Entry Agents vs. OpenCode, Cursor, Claude Code, Replit & Devin",
    description:
      "See where Entry Agents wins — durable cloud Ubuntu VMs, one-time USD/NGN passes, drop-proof runs — and when OpenCode, Cursor, or Replit is the better pick.",
  },
};

interface MatrixRow {
  feature: string;
  entry: string;
  opencode: string;
  cursor: string;
  claudeCode: string;
  replit: string;
  devin: string;
}

const COMPARISON_ROWS: MatrixRow[] = [
  {
    feature: "Starting paid price",
    entry: "$1.50 / 7d · $4 / month (one-time pass)",
    opencode: "Free OSS + BYOK · $10/mo Go",
    cursor: "$8/mo Plus · $30/mo Premium",
    claudeCode: "$20/mo Pro · $100/mo Max",
    replit: "$20/mo Core · $100/mo Pro",
    devin: "$20/mo Pro · $200/mo Max",
  },
  {
    feature: "Billing style",
    entry: "One-time weekly / monthly pass · no auto-renew",
    opencode: "BYOK or PAYG / monthly sub",
    cursor: "Monthly subscription",
    claudeCode: "Monthly sub (shared w/ chat)",
    replit: "Monthly sub + effort credits",
    devin: "Monthly sub / ACUs",
  },
  {
    feature: "Where code executes",
    entry:
      "Isolated Ubuntu VM (1 vCPU / 4 GB default; up to 4 vCPU / 16 GB on Scale · 100 GB)",
    opencode: "Your local machine (CLI / desktop)",
    cursor: "Local IDE (+ Cloud Agents on Premium+)",
    claudeCode: "Your local terminal / IDE",
    replit: "Hosted cloud container",
    devin: "Cloud VM sandbox",
  },
  {
    feature: "Laptop closed / Wi-Fi drop",
    entry: "Keeps running (4h · 16h · 24h) & reconciles",
    opencode: "Stops local session",
    cursor: "Local stops; Cloud Agents continue",
    claudeCode: "Stops local terminal session",
    replit: "Continues in hosted workspace",
    devin: "Async cloud execution",
  },
  {
    feature: "Local currency (Nigeria)",
    entry: "Native NGN bank transfer, card & USSD",
    opencode: "USD cards only",
    cursor: "USD cards only",
    claudeCode: "USD cards only",
    replit: "USD cards only",
    devin: "USD cards only",
  },
  {
    feature: "Model catalog",
    entry: "Live gateway catalog (see /model)",
    opencode: "200+ providers via BYOK + rotating free",
    cursor: "Multi-model frontier + proprietary",
    claudeCode: "Claude models only",
    replit: "Managed model routing",
    devin: "Managed model stack",
  },
  {
    feature: "Concurrent cloud VMs",
    entry: "Up to 3 (Builder) · 6 VMs / 8 vCPUs (Scale)",
    opencode: "Limited by your laptop",
    cursor: "Cloud Agents on $30+ tier",
    claudeCode: "Limited by your laptop",
    replit: "Single project container",
    devin: "Queued / plan-limited ACUs",
  },
  {
    feature: "Source availability",
    entry: "Public source on GitHub",
    opencode: "Open source (Apache 2.0)",
    cursor: "Closed source",
    claudeCode: "Closed source",
    replit: "Closed source",
    devin: "Closed source",
  },
];

const HIGHLIGHTS = [
  {
    title: "Drop-proof background runs",
    body: "Agent turns run on durable server workflows while code, builds, and dev servers execute in isolated Ubuntu VMs — shut your laptop or lose Wi-Fi and return to finished diffs.",
  },
  {
    title: "Pay once, including in Naira",
    body: "No surprise monthly auto-renewal and no failed dollar cards. Grab a 7-day or monthly pass (one UTC calendar month from activation) with USD card or Naira bank transfer, local card, or USSD.",
  },
  {
    title: "Real Linux VMs included",
    body: "Every workspace gets a 1 vCPU / 4 GB / 100 GB persistent Ubuntu VM (up to 4 vCPU / 16 GB on Scale) with live HTTPS port previews and snapshots.",
  },
  {
    title: "Live gateway pricing, no black box",
    body: "Check exact active models, context windows, and per-token prices on /model before you spend. Never-expiring Extra Credits carry forward anytime.",
  },
];

const HONEST_ALTERNATIVES = [
  {
    tool: "Pick OpenCode when…",
    reason:
      "You already have a fast laptop, reliable internet, and your own API keys (BYOK), and want access to 200+ providers with zero platform markup.",
  },
  {
    tool: "Pick Cursor when…",
    reason:
      "You want the fastest local tab-autocomplete and inline diff experience inside a desktop IDE alongside frontier models like Claude and GPT.",
  },
  {
    tool: "Pick Claude Code when…",
    reason:
      "You live in your local terminal, want deep codebase edits directly from Claude models, and already pay for a Claude Pro or Max subscription.",
  },
  {
    tool: "Pick Replit when…",
    reason:
      "You want an all-in-one browser builder with instant managed database provisioning, auth templates, and one-click consumer app hosting.",
  },
];

export default function ComparePage() {
  return (
    <div className="landing relative min-h-screen overflow-x-clip bg-(--l-bg) text-(--l-fg)">
      <CloudBackdrop />
      <LandingNav />

      <main className="relative z-10 mx-auto max-w-[1200px] px-4 pb-20 pt-24 sm:px-6 sm:pb-28 sm:pt-32 lg:px-8">
        {/* Editorial Header */}
        <header className="max-w-2xl">
          <h1 className="font-display text-balance text-3xl font-semibold leading-[1.06] tracking-[-0.03em] text-(--l-fg) sm:text-5xl">
            How Entry compares to OpenCode, Cursor, Claude Code, Replit, and
            Devin
          </h1>
          <p className="mt-4 text-sm leading-relaxed text-(--l-fg-2) sm:text-base">
            We do not try to beat local BYOK tools on raw token count. Entry
            wins when you want isolated Ubuntu cloud VMs (1 vCPU / 4 GB default,
            up to 4 vCPU / 16 GB on Scale) that keep running after you close
            your laptop — paid once in USD or Naira.
          </p>
          <div className="mt-7 flex flex-wrap items-center gap-3">
            <Link
              href="/login"
              className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-(--l-btn-bg) px-4 text-xs font-medium text-(--l-btn-fg) transition-opacity duration-150 hover:opacity-90"
            >
              <span>Start free</span>
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
            </Link>
            <Link
              href="/model"
              className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-(--l-border) bg-(--l-surface) px-4 text-xs font-medium text-(--l-fg) transition-colors duration-150 hover:bg-(--l-surface-3)"
            >
              <span>See live models</span>
            </Link>
          </div>
        </header>

        {/* Side-by-Side Matrix */}
        <section className="mt-12 sm:mt-16" aria-label="Comparison matrix">
          <div className="overflow-hidden rounded-2xl border border-(--l-border) bg-(--l-surface)">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[880px] border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-(--l-border) bg-(--l-surface-3)">
                    <th className="sticky left-0 z-10 bg-(--l-surface-2) px-4 py-3.5 text-xs font-medium text-(--l-fg-3) sm:px-6">
                      Capability
                    </th>
                    <th className="bg-(--l-surface-3) px-4 py-3.5 text-xs font-semibold text-(--l-fg)">
                      Entry Agents
                    </th>
                    <th className="px-4 py-3.5 text-xs font-medium text-(--l-fg-3)">
                      OpenCode
                    </th>
                    <th className="px-4 py-3.5 text-xs font-medium text-(--l-fg-3)">
                      Cursor
                    </th>
                    <th className="px-4 py-3.5 text-xs font-medium text-(--l-fg-3)">
                      Claude Code
                    </th>
                    <th className="px-4 py-3.5 text-xs font-medium text-(--l-fg-3)">
                      Replit
                    </th>
                    <th className="px-4 py-3.5 text-xs font-medium text-(--l-fg-3)">
                      Devin
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-(--l-border-subtle) tabular-nums">
                  {COMPARISON_ROWS.map((row) => (
                    <tr
                      key={row.feature}
                      className="transition-colors duration-150 hover:bg-(--l-surface-3)"
                    >
                      <td className="sticky left-0 z-10 bg-(--l-surface) px-4 py-3.5 font-medium text-(--l-fg) sm:px-6">
                        {row.feature}
                      </td>
                      <td className="bg-(--l-surface-3) px-4 py-3.5 font-medium text-(--l-fg)">
                        <span className="inline-flex items-start gap-2">
                          <Check
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-(--l-fg)"
                            strokeWidth={1.75}
                          />
                          <span>{row.entry}</span>
                        </span>
                      </td>
                      <td className="px-4 py-3.5 text-(--l-fg-2)">
                        {row.opencode}
                      </td>
                      <td className="px-4 py-3.5 text-(--l-fg-2)">
                        {row.cursor}
                      </td>
                      <td className="px-4 py-3.5 text-(--l-fg-2)">
                        {row.claudeCode}
                      </td>
                      <td className="px-4 py-3.5 text-(--l-fg-2)">
                        {row.replit}
                      </td>
                      <td className="px-4 py-3.5 text-(--l-fg-2)">
                        {row.devin}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="border-t border-(--l-border-subtle) px-4 py-3 text-xs text-(--l-fg-3) sm:px-6">
              Competitor pricing reflects public pricing pages as of December
              2026 — check each provider&apos;s site for current pricing. See{" "}
              <Link
                href="/model"
                className="underline decoration-(--l-border) underline-offset-4 hover:text-(--l-fg)"
              >
                /model
              </Link>{" "}
              for Entry&apos;s current active model catalog.
            </div>
          </div>
        </section>

        {/* Why Developers Switch 4-Card Breakdown */}
        <section className="mt-16 grid grid-cols-1 gap-px overflow-hidden rounded-2xl border border-(--l-border) bg-(--l-border) sm:grid-cols-2 lg:grid-cols-4">
          {HIGHLIGHTS.map((item) => (
            <div key={item.title} className="bg-(--l-surface) p-6">
              <h2 className="text-sm font-medium text-(--l-fg)">
                {item.title}
              </h2>
              <p className="mt-2 text-[13px] leading-relaxed text-(--l-fg-2)">
                {item.body}
              </p>
            </div>
          ))}
        </section>

        {/* Honesty Grid: When to pick another tool */}
        <section className="mt-16" aria-label="When to pick another tool">
          <h2 className="font-display text-xl font-semibold tracking-[-0.02em] text-(--l-fg)">
            When to pick another tool instead
          </h2>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-(--l-fg-2)">
            Different workflows deserve different tools. If one of these matches
            your setup better today, use it.
          </p>
          <div className="mt-6 grid grid-cols-1 gap-px overflow-hidden rounded-2xl border border-(--l-border) bg-(--l-border) sm:grid-cols-2 lg:grid-cols-4">
            {HONEST_ALTERNATIVES.map((item) => (
              <div key={item.tool} className="bg-(--l-surface) p-6">
                <h3 className="text-sm font-medium text-(--l-fg)">
                  {item.tool}
                </h3>
                <p className="mt-2 text-[13px] leading-relaxed text-(--l-fg-2)">
                  {item.reason}
                </p>
              </div>
            ))}
          </div>
        </section>

        {/* Quiet Bottom CTA */}
        <section className="mt-16 flex flex-col items-start justify-between gap-6 border-t border-(--l-border) pt-10 sm:flex-row sm:items-center">
          <div>
            <h2 className="font-display text-xl font-semibold tracking-[-0.02em] text-(--l-fg)">
              Try it on your own repository
            </h2>
            <p className="mt-1 text-sm text-(--l-fg-2)">
              Start free, or grab a one-time 7-day or monthly pass anytime.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Link
              href="/login"
              className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-(--l-btn-bg) px-4 text-xs font-medium text-(--l-btn-fg) transition-opacity duration-150 hover:opacity-90"
            >
              <span>Start free</span>
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
            </Link>
            <Link
              href="/pricing"
              className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-(--l-border) bg-(--l-surface) px-4 text-xs font-medium text-(--l-fg) transition-colors duration-150 hover:bg-(--l-surface-3)"
            >
              <span>View pricing</span>
            </Link>
          </div>
        </section>
      </main>

      <LandingFooter />
    </div>
  );
}
