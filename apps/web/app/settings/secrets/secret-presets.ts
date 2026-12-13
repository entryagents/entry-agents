export interface SecretQuickPreset {
  id: string;
  label: string;
  category: "AI" | "Cloud" | "Data" | "Payments" | "Messaging";
  envName: string;
  placeholder: string;
  hostHint?: string;
  description: string;
}

/**
 * Common API-key services that use bearer/API-key auth rather than OAuth.
 * Clicking a preset pre-fills the standard env var name and host lock so
 * users only paste their key once.
 */
export const SECRET_QUICK_PRESETS: SecretQuickPreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    category: "AI",
    envName: "OPENAI_API_KEY",
    placeholder: "sk-proj-...",
    hostHint: "https://api.openai.com",
    description: "GPT, Whisper, embeddings, and image APIs",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    category: "AI",
    envName: "ANTHROPIC_API_KEY",
    placeholder: "sk-ant-...",
    hostHint: "https://api.anthropic.com",
    description: "Claude Messages API for scripts and apps",
  },
  {
    id: "firecrawl",
    label: "Firecrawl",
    category: "AI",
    envName: "FIRECRAWL_API_KEY",
    placeholder: "fc-...",
    hostHint: "https://api.firecrawl.dev",
    description: "Web scraping, crawling, and markdown extraction",
  },
  {
    id: "exa",
    label: "Exa",
    category: "AI",
    envName: "EXA_API_KEY",
    placeholder: "exa_...",
    hostHint: "https://api.exa.ai",
    description: "Neural web and code search API",
  },
  {
    id: "tavily",
    label: "Tavily",
    category: "AI",
    envName: "TAVILY_API_KEY",
    placeholder: "tvly-...",
    hostHint: "https://api.tavily.com",
    description: "Real-time AI search and research API",
  },
  {
    id: "elevenlabs",
    label: "ElevenLabs",
    category: "AI",
    envName: "ELEVENLABS_API_KEY",
    placeholder: "sk_...",
    hostHint: "https://api.elevenlabs.io",
    description: "Text-to-speech and voice generation",
  },
  {
    id: "neon",
    label: "Neon",
    category: "Data",
    envName: "NEON_API_KEY",
    placeholder: "napi_...",
    hostHint: "https://console.neon.tech",
    description: "Serverless Postgres branching and SQL API",
  },
  {
    id: "rimbra",
    label: "Rimbra",
    category: "Cloud",
    envName: "RIMBRA_API_KEY",
    placeholder: "rmb_...",
    hostHint: "https://app.rimbra.app",
    description:
      "App hosting, managed databases, domains, email & WhatsApp API",
  },
  {
    id: "cloudflare",
    label: "Cloudflare",
    category: "Cloud",
    envName: "CLOUDFLARE_API_TOKEN",
    placeholder: "cfut_...",
    hostHint: "https://api.cloudflare.com",
    description: "Workers, R2 storage, D1, and DNS API",
  },
  {
    id: "stripe",
    label: "Stripe",
    category: "Payments",
    envName: "STRIPE_SECRET_KEY",
    placeholder: "sk_live_...",
    hostHint: "https://api.stripe.com",
    description: "Payments, subscriptions, and invoices",
  },
  {
    id: "resend",
    label: "Resend",
    category: "Messaging",
    envName: "RESEND_API_KEY",
    placeholder: "re_...",
    hostHint: "https://api.resend.com",
    description: "Transactional email delivery API",
  },
  {
    id: "posthog",
    label: "PostHog",
    category: "Data",
    envName: "POSTHOG_API_KEY",
    placeholder: "phx_...",
    hostHint: "https://us.posthog.com",
    description: "Product analytics, events, and feature flags",
  },
  {
    id: "perplexity",
    label: "Perplexity",
    category: "AI",
    envName: "PERPLEXITY_API_KEY",
    placeholder: "pplx-...",
    hostHint: "https://api.perplexity.ai",
    description: "Sonar grounded search and Q&A API",
  },
];
