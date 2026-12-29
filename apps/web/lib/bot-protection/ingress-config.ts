type Env = Readonly<Record<string, string | undefined>>;
export type BotMode = "vercel" | "selfhost-rate" | "invalid";
export interface IngressConfig {
  origin: string;
  url: string;
  scopeKey: Buffer;
}

/** Public mode must match the runtime. Never use request headers for mode. */
export function readBotEnvironment(): Env {
  return {
    NODE_ENV: process.env.NODE_ENV,
    VERCEL_DEPLOYMENT_ID: process.env.VERCEL_DEPLOYMENT_ID,
    ENTRY_WORKFLOW_BACKEND: process.env.ENTRY_WORKFLOW_BACKEND,
    WORKFLOW_TARGET_WORLD: process.env.WORKFLOW_TARGET_WORLD,
    ENTRY_BOT_PROTECTION: process.env.ENTRY_BOT_PROTECTION,
    NEXT_PUBLIC_ENTRY_BOT_PROTECTION:
      process.env.NEXT_PUBLIC_ENTRY_BOT_PROTECTION,
    ENTRY_INGRESS_POSTGRES_URL: process.env.ENTRY_INGRESS_POSTGRES_URL,
    ENTRY_INGRESS_SCOPE_SECRET: process.env.ENTRY_INGRESS_SCOPE_SECRET,
    BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
  };
}
export function resolveBotMode(env: Env): BotMode {
  const selfHosted =
    env.ENTRY_WORKFLOW_BACKEND !== undefined ||
    env.WORKFLOW_TARGET_WORLD === "@workflow/world-postgres" ||
    (env.NODE_ENV === "production" && !env.VERCEL_DEPLOYMENT_ID);
  const runtime = env.ENTRY_BOT_PROTECTION;
  const built = env.NEXT_PUBLIC_ENTRY_BOT_PROTECTION;
  if (selfHosted || runtime === "selfhost-rate" || built === "selfhost-rate") {
    return env.ENTRY_WORKFLOW_BACKEND === "postgres" &&
      env.WORKFLOW_TARGET_WORLD === "@workflow/world-postgres" &&
      runtime === "selfhost-rate" &&
      built === "selfhost-rate"
      ? "selfhost-rate"
      : "invalid";
  }
  return (!runtime || runtime === "vercel") && (!built || built === "vercel")
    ? "vercel"
    : "invalid";
}
export function isDedicatedIngressUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (
      (u.protocol === "postgres:" || u.protocol === "postgresql:") &&
      u.hostname === "127.0.0.1" &&
      Boolean(u.port) &&
      Number(u.port) > 0 &&
      Number(u.port) <= 65535 &&
      u.username === "entry_ingress" &&
      Boolean(u.password) &&
      u.pathname === "/entry_ingress" &&
      !u.search &&
      !u.hash &&
      !raw.includes("?") &&
      !raw.includes("#")
    );
  } catch {
    return false;
  }
}
export function resolveIngressConfig(env: Env): IngressConfig | null {
  const url = env.ENTRY_INGRESS_POSTGRES_URL;
  const key = env.ENTRY_INGRESS_SCOPE_SECRET;
  const raw = env.BETTER_AUTH_URL;
  if (
    resolveBotMode(env) !== "selfhost-rate" ||
    !url ||
    !isDedicatedIngressUrl(url) ||
    !key ||
    !/^[a-fA-F0-9]{64}$/.test(key) ||
    !raw
  )
    return null;
  try {
    if (
      !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*\/?$/.test(
        raw,
      )
    )
      return null;
    const parsed = new URL(raw);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash ||
      (raw !== parsed.origin && raw !== parsed.origin + "/") ||
      /(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid)$/.test(
        parsed.hostname,
      )
    )
      return null;
    return { origin: parsed.origin, url, scopeKey: Buffer.from(key, "hex") };
  } catch {
    return null;
  }
}

export function isAllowedIngressOrigin(
  config: IngressConfig,
  headers: Headers,
): boolean {
  return (
    headers.get("origin") === config.origin &&
    headers.get("sec-fetch-site") !== "cross-site"
  );
}
