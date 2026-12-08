import {
  ArrowRight,
  Check,
  Clock,
  Cpu,
  Layers,
  ShieldCheck,
  Wallet,
} from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { LandingFooter } from "@/components/landing/footer";
import { LandingNav } from "@/components/landing/nav";
import { SITE_URL } from "@/lib/site";

export const metadata: Metadata = {
  title: "Compare Entry Agents",
  description:
    "Compare Entry Agents against Tembo, RepoBird, Kilo Code, and AWS Kiro on pricing, included Linux VM hours, concurrent sandboxes, and background run duration.",
  alternates: {
    canonical: "/compare",
  },
  openGraph: {
    url: `${SITE_URL}/compare`,
    title: "Compare Entry Agents vs. other cloud coding agents",
    description:
      "Side-by-side comparison of Entry Agents, Tembo, RepoBird, Kilo Code, and AWS Kiro across pricing, VM compute billing, concurrency, and background runs.",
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
    feature: "Starting paid price",
    entry: "$1.50 / 7d (Sprint) or $4 / 28d",
    tembo: "$20 / mo",
    repobird: "$20 / mo",
    kilo: "Pay-as-you-go + $20 / mo tiers",
    kiro: "$20 / mo (Pro)",
  },
  {
    feature: "Weekly sprint option",
    entry: "Yes — 7-day Sprint, Builder, Scale",
    tembo: "Monthly only",
    repobird: "Monthly only",
    kilo: "Monthly / top-up",
    kiro: "Monthly only",
  },
  {
    feature: "Linux sandbox VM billing",
    entry: "Included hours + $0.12/hr from balance",
    tembo: "Bundled per-task limits",
    repobird: "Usage-billed separately",
    kilo: "Local IDE or BYO cloud",
    kiro: "Local IDE (no cloud Linux VM)",
  },
  {
    feature: "Concurrent cloud VMs",
    entry: "Up to 3 (Builder) or 6 (Scale)",
    tembo: "Task queue concurrency",
    repobird: "Plan-capped containers",
    kilo: "Local machine bound",
    kiro: "Local machine bound",
  },
  {
    feature: "Heavy VM option",
    entry: "Opt-in 2 vCPU / 4 GiB toggle (Scale)",
    tembo: "Fixed container profile",
    repobird: "Fixed container profile",
    kilo: "Local hardware",
    kiro: "Local hardware",
  },
  {
    feature: "Background run duration",
    entry: "4h Sprint · 16h Builder · 24h Scale",
    tembo: "Async PR tasks",
    repobird: "Session-scoped runs",
    kilo: "Foreground IDE session",
    kiro: "Foreground IDE session",
  },
  {
    feature: "Model access & stretch",
    entry: "All frontier models + Flash stretch + :free at $0",
    tembo: "Selected frontier models",
    repobird: "Multi-model",
    kilo: "Multi-model (at list API rates)",
    kiro: "Claude-focused tiers",
  },
  {
    feature: "Extra credits expiration",
    entry: "Never expire · bypass pacing caps",
    tembo: "Monthly reset",
    repobird: "Monthly reset",
    kilo: "Top-up wallet",
    kiro: "Monthly reset",
  },
  {
    feature: "Workspace persistence",
    entry: "R2 workspace snapshots (up to 30 days)",
    tembo: "Git branch / PR artifacts",
    repobird: "Ephemeral containers",
    kilo: "Local filesystem",
    kiro: "Local filesystem",
  },
];

const SWITCH_REASONS = [
  {
    icon: Wallet,
    title: "No separate sandbox bill",
    body: "Every paid plan includes $0-drain Linux VM hours (up to 50h on Scale). If you run past included hours, overflow compute draws quietly from your existing balance at $0.12/hr — never locking you out with stranded AI credits.",
  },
  {
    icon: Clock,
    title: "Weekly or monthly without lock-in",
    body: "Need a coding agent for a weekend launch or a 7-day sprint? Start with Sprint Weekly at $1.50 for 7 days instead of committing to a $20 monthly seat before you ship your first PR.",
  },
  {
    icon: Cpu,
    title: "Multi-VM parallelism with instant R2 snapshots",
    body: "Run up to 3 concurrent VMs on Builder or 6 on Scale, with an opt-in 2 vCPU / 4 GiB Heavy VM toggle for heavy builds. Idle secondary VMs snapshot to R2 cleanly so you never pay for forgotten compute.",
  },
  {
    icon: Layers,
    title: "All models plus Flash stretch and $0 :free tier",
    body: "Use frontier models when precision matters, stretch your balance further on Flash deals, and keep shipping on :free models with zero-cost virtual_bash even after a daily cap.",
  },
];

export default function ComparePage() {
  return (
    <div className="min-h-screen bg-background text-foreground">
      <LandingNav />

      <main className="mx-auto max-w-6xl px-4 py-12 sm:px-6 lg:py-16">
        {/* Hero & Positioning Header */}
        <section className="max-w-3xl space-y-4">
          <div className="inline-flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-1 text-xs font-medium text-muted-foreground">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" />
            <span>Cloud coding agent comparison</span>
          </div>
          <h1 className="text-3xl font-medium tracking-tight text-foreground sm:text-4xl">
            How Entry Agents compares to other cloud coding agents
          </h1>
          <p className="text-sm leading-relaxed text-muted-foreground sm:text-base">
            Most cloud agents force a $20/month entry point or bill sandbox VMs
            separately from model usage. Entry combines isolated Linux VMs,
            transparent credit balance overflow, and 7-day or 28-day plans
            starting at $1.50.
          </p>
          <div className="flex flex-wrap items-center gap-3 pt-1">
            <Link
              href="/login"
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-emerald-600 px-4 text-xs font-medium text-white transition-colors hover:bg-emerald-500"
            >
              <span>Start building free</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
            <Link
              href="/pricing"
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-background px-4 text-xs font-medium text-foreground transition-colors hover:bg-muted"
            >
              <span>View weekly and monthly plans</span>
            </Link>
          </div>
        </section>

        {/* Side-by-Side Comparison Matrix */}
        <section className="mt-12 rounded-2xl border border-border/80 bg-card">
          <div className="border-b border-border/80 px-6 py-4">
            <h2 className="text-sm font-medium text-foreground">
              Side-by-side feature and pricing matrix
            </h2>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-left text-xs">
              <thead>
                <tr className="border-b border-border/60 text-muted-foreground">
                  <th className="px-6 py-3.5 font-medium">Capability</th>
                  <th className="bg-emerald-500/5 px-4 py-3.5 font-semibold text-foreground">
                    Entry Agents
                  </th>
                  <th className="px-4 py-3.5 font-medium">Tembo</th>
                  <th className="px-4 py-3.5 font-medium">RepoBird</th>
                  <th className="px-4 py-3.5 font-medium">Kilo Code</th>
                  <th className="px-4 py-3.5 font-medium">AWS Kiro</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50 tabular-nums">
                {COMPARISON_ROWS.map((row) => (
                  <tr key={row.feature} className="hover:bg-muted/20">
                    <td className="px-6 py-3.5 font-medium text-foreground">
                      {row.feature}
                    </td>
                    <td className="bg-emerald-500/5 px-4 py-3.5 font-medium text-foreground">
                      <span className="inline-flex items-start gap-1.5">
                        <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
                        <span>{row.entry}</span>
                      </span>
                    </td>
                    <td className="px-4 py-3.5 text-muted-foreground">
                      {row.tembo}
                    </td>
                    <td className="px-4 py-3.5 text-muted-foreground">
                      {row.repobird}
                    </td>
                    <td className="px-4 py-3.5 text-muted-foreground">
                      {row.kilo}
                    </td>
                    <td className="px-4 py-3.5 text-muted-foreground">
                      {row.kiro}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="border-t border-border/60 px-6 py-3 text-[11px] text-muted-foreground">
            Competitor pricing verified from public pricing pages as of December
            2026.
          </div>
        </section>

        {/* 4-Card Why Developers Switch */}
        <section className="mt-14 space-y-5">
          <div className="space-y-1">
            <h2 className="text-xl font-medium tracking-tight text-foreground">
              Why developers switch
            </h2>
            <p className="text-sm text-muted-foreground">
              Built for real repositories, long background runs, and predictable
              spend.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {SWITCH_REASONS.map((item) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.title}
                  className="rounded-2xl border border-border/80 bg-card p-6"
                >
                  <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-border bg-muted/40">
                    <Icon
                      className="h-4 w-4 text-emerald-500"
                      strokeWidth={1.75}
                    />
                  </div>
                  <h3 className="mt-4 text-sm font-medium text-foreground">
                    {item.title}
                  </h3>
                  <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                    {item.body}
                  </p>
                </div>
              );
            })}
          </div>
        </section>

        {/* Bottom Proof Strip & CTA */}
        <section className="mt-14 rounded-2xl border border-border/80 bg-card p-6 sm:p-8">
          <div className="flex flex-col gap-6 lg:flex-row lg:items-center lg:justify-between">
            <div className="max-w-xl space-y-2">
              <h2 className="text-lg font-medium tracking-tight text-foreground">
                Ready to run real Linux sandboxes without a separate VM bill
              </h2>
              <p className="text-xs leading-relaxed text-muted-foreground sm:text-sm">
                Start free with $1.00 starter credit and 2 included Linux VM
                hours, or unlock 7 days of Sprint for $1.50 with 100% of your
                plan price back as model credit.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Link
                href="/login"
                className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-emerald-600 px-4 text-xs font-medium text-white transition-colors hover:bg-emerald-500"
              >
                <span>Start building free</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </Link>
              <Link
                href="/pricing"
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-background px-4 text-xs font-medium text-foreground transition-colors hover:bg-muted"
              >
                <span>View weekly and monthly plans</span>
              </Link>
            </div>
          </div>
        </section>
      </main>

      <LandingFooter />
    </div>
  );
}
