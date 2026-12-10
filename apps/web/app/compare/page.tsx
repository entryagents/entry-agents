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
    "Side-by-side comparison of Entry Agents against Tembo, RepoBird, Kilo Code, and AWS Kiro on pricing, Linux workspaces, concurrency, and background runs.",
  alternates: {
    canonical: "/compare",
  },
  openGraph: {
    url: `${SITE_URL}/compare`,
    title: "Compare Entry Agents vs. other cloud coding agents",
    description:
      "Compare Entry Agents, Tembo, RepoBird, Kilo Code, and AWS Kiro across pricing, VM compute billing, concurrency, and background runs.",
  },
};

interface MatrixRow {
  feature: string;
  entry: string;
  tembo: string;
  repobird: string;
  kilo: string;
  kiro: string;
}

const COMPARISON_ROWS: MatrixRow[] = [
  {
    feature: "Starting paid plan",
    entry: "$1.50 / wk or $4 / mo",
    tembo: "$60 / mo",
    repobird: "$20 / mo",
    kilo: "$19 / mo",
    kiro: "$20 / mo",
  },
  {
    feature: "Weekly plans",
    entry: "7-day Sprint, Builder, Scale",
    tembo: "Monthly only",
    repobird: "Monthly only",
    kilo: "Monthly / top-up",
    kiro: "Monthly only",
  },
  {
    feature: "Workspace billing",
    entry: "Included vCPU-hrs \u00b7 extra from credit balance",
    tembo: "Billed from minute 1 ($0.0378/vCPU-hr + RAM)",
    repobird: "PR-runner container",
    kilo: "Separate compute bill ($0.60\u2013$1.20/hr)",
    kiro: "Local IDE only",
  },
  {
    feature: "Concurrent cloud VMs",
    entry: "Up to 3 (Builder) \u00b7 6 VMs / 8 vCPUs (Scale)",
    tembo: "Queued tasks",
    repobird: "Async PR runs",
    kilo: "Cloud container per task",
    kiro: "Local machine",
  },
  {
    feature: "Heavy compute option",
    entry: "1 / 2 / 4 vCPU up to 16 GB \u00b7 Session Boost auto-revert",
    tembo: "Fixed profile",
    repobird: "Fixed profile",
    kilo: "Separate hourly tier",
    kiro: "Local machine",
  },
  {
    feature: "Background runs",
    entry: "4h \u00b7 16h \u00b7 24h",
    tembo: "Async PR tasks",
    repobird: "Per-PR runs",
    kilo: "Session scoped",
    kiro: "Foreground IDE",
  },
  {
    feature: "Models & stretch",
    entry: "All frontier + 2x\u20133x Flash stretch + :free",
    tembo: "Selected models",
    repobird: "Multi-model",
    kilo: "BYO / list rates (5% top-up fee)",
    kiro: "Claude tiers (opaque credits)",
  },
  {
    feature: "Extra credits",
    entry: "Never expire \u00b7 0% processing fee",
    tembo: "Monthly reset",
    repobird: "Monthly reset",
    kilo: "5% processing fee",
    kiro: "$0.04/credit (2x rate, 12-mo expiry)",
  },
];

const HIGHLIGHTS = [
  {
    title: "$4\u2013$25 plans plus weekly pay-as-you-ship",
    body: "Start at $1.50/week or $4/month with 100% price-to-credit pass-through. Scale up for a sprint or stay on calendar-month billing.",
  },
  {
    title: "No separate sandbox bill",
    body: "Every plan includes vCPU-hours (up to 60 vCPU-hrs on Scale). Extra compute draws automatically from your credit balance at $0.12 / $0.24 / $0.48 per hr.",
  },
  {
    title: "Instant virtual_bash + ~1.7s Boxd Linux VMs",
    body: "Read-only commands run instantly at zero VM cost. When real Linux compute is needed, boot 1\u20134 vCPU (up to 16 GB RAM) with Session Boost auto-revert.",
  },
  {
    title: "Model Deals (2x\u20133x stretch) + Smart Auto-Route",
    body: "Stretch your wallet up to 3x on Flash models, route automatically by task, and fall back to $0 :free models without losing your workspace.",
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
            Cloud coding agents without the $20\u2013$60 tax\u2014or a separate VM bill
          </h1>
          <p className="mt-4 text-sm leading-relaxed text-(--l-fg-2) sm:text-base">
            Start at $1.50/week or $4/month. Instant zero-boot virtual_bash,
            on-demand 1\u20134 vCPU Boxd Linux sandboxes, and 2x\u20133x Model Deals in
            one transparent wallet.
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
              href="/pricing"
              className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-(--l-border) bg-(--l-surface) px-4 text-xs font-medium text-(--l-fg) transition-colors duration-150 hover:bg-(--l-surface-3)"
            >
              <span>View pricing</span>
            </Link>
          </div>
        </header>

        {/* Side-by-Side Matrix */}
        <section className="mt-12 sm:mt-16" aria-label="Comparison matrix">
          <div className="overflow-hidden rounded-2xl border border-(--l-border) bg-(--l-surface)">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[720px] border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-(--l-border) bg-(--l-surface-3)">
                    <th className="sticky left-0 z-10 bg-(--l-surface-2) px-4 py-3.5 text-xs font-medium text-(--l-fg-3) sm:px-6">
                      Capability
                    </th>
                    <th className="bg-(--l-surface-3) px-4 py-3.5 text-xs font-semibold text-(--l-fg)">
                      Entry Agents
                    </th>
                    <th className="px-4 py-3.5 text-xs font-medium text-(--l-fg-3)">
                      Tembo
                    </th>
                    <th className="px-4 py-3.5 text-xs font-medium text-(--l-fg-3)">
                      RepoBird
                    </th>
                    <th className="px-4 py-3.5 text-xs font-medium text-(--l-fg-3)">
                      Kilo Code
                    </th>
                    <th className="px-4 py-3.5 text-xs font-medium text-(--l-fg-3)">
                      AWS Kiro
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
                        {row.tembo}
                      </td>
                      <td className="px-4 py-3.5 text-(--l-fg-2)">
                        {row.repobird}
                      </td>
                      <td className="px-4 py-3.5 text-(--l-fg-2)">
                        {row.kilo}
                      </td>
                      <td className="px-4 py-3.5 text-(--l-fg-2)">
                        {row.kiro}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="border-t border-(--l-border-subtle) px-4 py-3 text-xs text-(--l-fg-3) sm:px-6">
              Competitor pricing verified from public pricing pages as of
              December 2026.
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

        {/* Quiet Bottom CTA */}
        <section className="mt-16 flex flex-col items-start justify-between gap-6 border-t border-(--l-border) pt-10 sm:flex-row sm:items-center">
          <div>
            <h2 className="font-display text-xl font-semibold tracking-[-0.02em] text-(--l-fg)">
              Try it on your own repository
            </h2>
            <p className="mt-1 text-sm text-(--l-fg-2)">
              Start free, or pick a weekly or monthly plan anytime.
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
