import { Plus } from "lucide-react";
import Link from "next/link";

const faqs: readonly { question: string; answer: string }[] = [
  {
    question: "What happens if I close my laptop or lose signal mid-turn",
    answer:
      "Every turn runs on durable server checkpoints while models are called via Entry's API gateway — not your browser tab or inside the VM. Commands, builds, files, and dev servers run inside an isolated Ubuntu 24.04 VM (1–4 vCPU, 4–16 GB RAM, 100 GB persistent disk under /home/boxd). If your Wi-Fi drops, your laptop sleeps, or you switch to your phone, the workflow keeps running for up to 24 hours on Scale and reconciles every message and file diff when you return.",
  },
  {
    question: "How is Entry different from OpenCode, Cursor, or Claude Code",
    answer:
      "OpenCode and Claude Code run on your local machine — great if you already have a fast laptop, reliable power, and your own API keys. Entry orchestrates agent turns on durable server workflows (calling models over API) and executes code, tests, and dev servers inside isolated cloud Linux VMs with HTTPS port previews, workspace snapshots, and one-time passes. If you want local BYOK coding in your terminal, use OpenCode; if you want drop-proof cloud runs with zero setup, use Entry.",
  },
  {
    question: "How do one-time passes, Naira bank transfers, and credits work",
    answer:
      "Every paid pass is a one-time 7-day or one-calendar-month purchase with no automatic renewal. The pass starts when payment is confirmed; any existing pass period and unused pass credit are replaced, while purchased Extra Credits are kept. You can pay by card in USD or via Naira bank transfer, local card, or USSD in Nigeria. Model usage draws from your balance at the published rates on /model, included VM hours come with every pass, and Extra Credits never expire.",
  },
  {
    question: "Which models are available right now",
    answer:
      "Live models, pricing, and context windows change as providers update their catalogs. Check /model for the exact list currently active on the gateway before choosing a pass.",
  },
  {
    question: "Do I need a GitHub repository to start",
    answer:
      "No. You can start from a blank Ubuntu workspace or uploaded files, build and preview an application live over HTTPS, and optionally attach a GitHub repository later to commit or open a pull request.",
  },
  {
    question: "Which tools and workplace apps can agents connect to",
    answer:
      "Alongside native GitHub repositories and Vercel previews, you can authorize Gmail, Slack, Notion, Linear, Google Calendar, Jira, Figma, and custom MCP servers from Settings → Connections.",
  },
];

const faqStructuredData = {
  "@context": "https://schema.org",
  "@type": "FAQPage",
  mainEntity: faqs.map((f) => ({
    "@type": "Question",
    name: f.question,
    acceptedAnswer: {
      "@type": "Answer",
      text: f.answer,
    },
  })),
};

export function LandingFaq() {
  return (
    <section aria-label="Frequently asked questions">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(faqStructuredData).replace(/</g, "\u003C"),
        }}
      />
      <div className="mx-auto max-w-[1280px] px-4 sm:px-6 lg:px-10">
        <div className="grid gap-10 border-t border-(--l-border) py-16 sm:py-24 lg:grid-cols-[minmax(240px,360px)_1fr]">
          <div className="min-w-0">
            <h2 className="font-display text-balance text-3xl font-semibold leading-[1.06] tracking-[-0.03em] sm:text-4xl">
              Questions, answered
            </h2>
            <p className="mt-3 max-w-sm text-sm leading-relaxed text-(--l-fg-2)">
              Practical details on durability, credits, and connections. For
              hands-on prompt recipes see the{" "}
              <Link
                href="/guide"
                className="underline decoration-(--l-border) underline-offset-4 transition-colors hover:text-(--l-fg)"
              >
                builder guide
              </Link>
              .
            </p>
          </div>

          <div className="min-w-0 divide-y divide-(--l-border-subtle) border-y border-(--l-border-subtle)">
            {faqs.map((f, index) => (
              <details
                key={f.question}
                open={index === 0}
                className="group py-5"
              >
                <summary className="flex cursor-pointer list-none items-center justify-between gap-4 text-sm font-medium text-(--l-fg) marker:content-none [&::-webkit-details-marker]:hidden">
                  <span>{f.question}</span>
                  <Plus
                    aria-hidden="true"
                    className="size-4 shrink-0 text-(--l-fg-3) transition-transform duration-150 group-open:rotate-45"
                    strokeWidth={1.5}
                  />
                </summary>
                <p className="mt-3 pr-8 text-sm leading-relaxed text-(--l-fg-2)">
                  {f.answer}
                </p>
              </details>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
