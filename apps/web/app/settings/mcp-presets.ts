import type { CreateMcpServerInput } from "@/hooks/use-mcp-servers";

export interface McpPresetSecretSpec {
  /** Standard secret name in Entry's encrypted API Keys vault (e.g. NEON_API_KEY). */
  secretName: string;
  /** Where the secret is injected: HTTP header or Stdio env var. */
  target: "header" | "env";
  /** Header name (e.g. "Authorization") or env var name. */
  fieldName: string;
  /** Optional prefix before {{SECRET:...}}, e.g. "Bearer ". */
  valuePrefix?: string;
  /** Optional host lock when auto-saving a new key to the vault. */
  hostHint?: string;
  placeholder: string;
}

export interface McpQuickPreset {
  id: string;
  label: string;
  category:
    | "Docs"
    | "Database"
    | "Cloud"
    | "Search"
    | "Engineering"
    | "Browser";
  description: string;
  config: CreateMcpServerInput;
  secret?: McpPresetSecretSpec;
}

/**
 * Verified 2026 official remote Streamable HTTP and sandbox Stdio MCP servers.
 * Credentials are always bound via `{{SECRET:NAME}}` so raw tokens never live
 * in plaintext MCP configs.
 */
export const MCP_QUICK_PRESETS: McpQuickPreset[] = [
  {
    id: "context7",
    label: "Context7",
    category: "Docs",
    description: "Up-to-date docs and code examples for any library or SDK",
    config: {
      name: "context7",
      transport: "http",
      url: "https://mcp.context7.com/mcp",
    },
  },
  {
    id: "deepwiki",
    label: "DeepWiki",
    category: "Docs",
    description: "Ask architecture questions about any public GitHub repo",
    config: {
      name: "deepwiki",
      transport: "http",
      url: "https://mcp.deepwiki.com/mcp",
    },
  },
  {
    id: "rimbra",
    label: "Rimbra",
    category: "Cloud",
    description:
      "Deploy apps, manage Postgres/MySQL/Redis, domains, email & WhatsApp",
    config: {
      name: "rimbra",
      transport: "http",
      url: "https://app.rimbra.app/mcp",
    },
    secret: {
      secretName: "RIMBRA_API_KEY",
      target: "header",
      fieldName: "Authorization",
      valuePrefix: "Bearer ",
      hostHint: "https://app.rimbra.app",
      placeholder: "rmb_...",
    },
  },
  {
    id: "neon",
    label: "Neon Postgres",
    category: "Database",
    description: "Manage Neon branches, run SQL queries, and inspect schemas",
    config: {
      name: "neon",
      transport: "http",
      url: "https://mcp.neon.tech/mcp",
    },
    secret: {
      secretName: "NEON_API_KEY",
      target: "header",
      fieldName: "Authorization",
      valuePrefix: "Bearer ",
      hostHint: "https://mcp.neon.tech",
      placeholder: "napi_...",
    },
  },
  {
    id: "supabase",
    label: "Supabase",
    category: "Database",
    description: "Inspect Postgres tables, run SQL, and manage edge functions",
    config: {
      name: "supabase",
      transport: "http",
      url: "https://mcp.supabase.com/mcp",
    },
    secret: {
      secretName: "SUPABASE_ACCESS_TOKEN",
      target: "header",
      fieldName: "Authorization",
      valuePrefix: "Bearer ",
      hostHint: "https://mcp.supabase.com",
      placeholder: "sbp_...",
    },
  },
  {
    id: "cloudflare",
    label: "Cloudflare",
    category: "Cloud",
    description: "Manage Workers, KV, R2 buckets, D1 databases, and DNS",
    config: {
      name: "cloudflare",
      transport: "http",
      url: "https://mcp.cloudflare.com/mcp",
    },
    secret: {
      secretName: "CLOUDFLARE_API_TOKEN",
      target: "header",
      fieldName: "Authorization",
      valuePrefix: "Bearer ",
      hostHint: "https://mcp.cloudflare.com",
      placeholder: "cfut_...",
    },
  },
  {
    id: "stripe",
    label: "Stripe",
    category: "Cloud",
    description:
      "Inspect customers, invoices, subscriptions, and payment intents",
    config: {
      name: "stripe",
      transport: "http",
      url: "https://mcp.stripe.com",
    },
    secret: {
      secretName: "STRIPE_SECRET_KEY",
      target: "header",
      fieldName: "Authorization",
      valuePrefix: "Bearer ",
      hostHint: "https://mcp.stripe.com",
      placeholder: "rk_live_...",
    },
  },
  {
    id: "exa",
    label: "Exa Search",
    category: "Search",
    description: "Neural web search, code search, and live company research",
    config: {
      name: "exa",
      transport: "http",
      url: "https://mcp.exa.ai/mcp",
    },
    secret: {
      secretName: "EXA_API_KEY",
      target: "header",
      fieldName: "x-api-key",
      hostHint: "https://mcp.exa.ai",
      placeholder: "exa_...",
    },
  },
  {
    id: "firecrawl",
    label: "Firecrawl",
    category: "Search",
    description: "Scrape, crawl, and extract structured markdown from websites",
    config: {
      name: "firecrawl",
      transport: "http",
      url: "https://mcp.firecrawl.dev/mcp",
    },
    secret: {
      secretName: "FIRECRAWL_API_KEY",
      target: "header",
      fieldName: "Authorization",
      valuePrefix: "Bearer ",
      hostHint: "https://mcp.firecrawl.dev",
      placeholder: "fc-...",
    },
  },
  {
    id: "linear",
    label: "Linear",
    category: "Engineering",
    description: "Search issues, update cycles, and file engineering tickets",
    config: {
      name: "linear",
      transport: "http",
      url: "https://mcp.linear.app/mcp",
    },
    secret: {
      secretName: "LINEAR_API_KEY",
      target: "header",
      fieldName: "Authorization",
      valuePrefix: "Bearer ",
      hostHint: "https://mcp.linear.app",
      placeholder: "lin_api_...",
    },
  },
  {
    id: "sentry",
    label: "Sentry",
    category: "Engineering",
    description:
      "Query production exceptions, stack traces, and release health",
    config: {
      name: "sentry",
      transport: "http",
      url: "https://mcp.sentry.dev/mcp",
    },
    secret: {
      secretName: "SENTRY_AUTH_TOKEN",
      target: "header",
      fieldName: "Authorization",
      valuePrefix: "Bearer ",
      hostHint: "https://mcp.sentry.dev",
      placeholder: "sntrys_...",
    },
  },
  {
    id: "playwright",
    label: "Playwright",
    category: "Browser",
    description:
      "Run headless browser automation inside your workspace sandbox",
    config: {
      name: "playwright",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@playwright/mcp@latest"],
    },
  },
  {
    id: "github-stdio",
    label: "GitHub (Stdio)",
    category: "Engineering",
    description: "Official GitHub MCP server running via npx inside sandbox",
    config: {
      name: "github-mcp",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
    },
    secret: {
      secretName: "GITHUB_TOKEN",
      target: "env",
      fieldName: "GITHUB_PERSONAL_ACCESS_TOKEN",
      placeholder: "ghp_...",
    },
  },
];

export interface ParsedMcpJsonResult {
  servers: CreateMcpServerInput[];
  errors: string[];
}

function normalizeServerName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return /^[a-z0-9]/.test(cleaned) ? cleaned : `mcp-${cleaned || "server"}`;
}

export function parseMcpJsonImport(rawJson: string): ParsedMcpJsonResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { servers: [], errors: ["Invalid JSON syntax"] };
  }

  if (!parsed || typeof parsed !== "object") {
    return { servers: [], errors: ["JSON root must be an object"] };
  }

  const root = parsed as Record<string, unknown>;
  const mapSource =
    root.mcpServers && typeof root.mcpServers === "object"
      ? (root.mcpServers as Record<string, unknown>)
      : root.servers && typeof root.servers === "object"
        ? (root.servers as Record<string, unknown>)
        : root;

  const servers: CreateMcpServerInput[] = [];
  const errors: string[] = [];

  for (const [rawKey, rawConfig] of Object.entries(mapSource)) {
    if (!rawConfig || typeof rawConfig !== "object") continue;
    const entry = rawConfig as Record<string, unknown>;
    const name = normalizeServerName(
      typeof entry.name === "string" ? entry.name : rawKey,
    );

    if (typeof entry.command === "string" && entry.command.trim()) {
      const args = Array.isArray(entry.args)
        ? entry.args.filter((item): item is string => typeof item === "string")
        : undefined;
      const env =
        entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)
          ? Object.fromEntries(
              Object.entries(entry.env as Record<string, unknown>).map(
                ([k, v]) => [k, String(v ?? "")],
              ),
            )
          : undefined;
      servers.push({
        name,
        transport: "stdio",
        command: entry.command.trim(),
        ...(args && args.length > 0 ? { args } : {}),
        ...(env && Object.keys(env).length > 0 ? { env } : {}),
      });
      continue;
    }

    const url =
      typeof entry.url === "string"
        ? entry.url.trim()
        : typeof entry.serverUrl === "string"
          ? entry.serverUrl.trim()
          : "";
    if (!url) {
      errors.push(`"${rawKey}": missing command or url`);
      continue;
    }

    const rawTransport =
      typeof entry.transport === "string"
        ? entry.transport.toLowerCase()
        : typeof entry.type === "string"
          ? entry.type.toLowerCase()
          : url.toLowerCase().includes("sse")
            ? "sse"
            : "http";
    const transport: "http" | "sse" = rawTransport === "sse" ? "sse" : "http";

    const headers =
      entry.headers &&
      typeof entry.headers === "object" &&
      !Array.isArray(entry.headers)
        ? Object.fromEntries(
            Object.entries(entry.headers as Record<string, unknown>).map(
              ([k, v]) => [k, String(v ?? "")],
            ),
          )
        : undefined;

    servers.push({
      name,
      transport,
      url,
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    });
  }

  if (servers.length === 0 && errors.length === 0) {
    errors.push(
      'No MCP servers found. Expected { "mcpServers": { "name": { ... } } }',
    );
  }

  return { servers, errors };
}
