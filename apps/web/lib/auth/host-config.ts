function normalizeHost(value?: string): string | null {
  if (!value) {
    return null;
  }

  try {
    return new URL(
      value.startsWith("http://") || value.startsWith("https://")
        ? value
        : `https://${value}`,
    ).host;
  } catch {
    return null;
  }
}

function getWildcardHostPattern(host: string): string | null {
  const hostname = host.split(":")[0];
  if (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname.startsWith("[")
  ) {
    return null;
  }

  return `*.${host}`;
}

function getSelfHostedAuthOrigin(env: NodeJS.ProcessEnv): URL | null {
  if (
    env.ENTRY_WORKFLOW_BACKEND !== "postgres" ||
    env.NODE_ENV !== "production"
  ) {
    return null;
  }
  const invalid = () =>
    new Error(
      "Self-host production requires a canonical HTTPS BETTER_AUTH_URL",
    );
  // Require an ordinary public DNS hostname (not a literal IP, private
  // suffix, arbitrary port, encoded authority, userinfo or URL backslash).
  if (
    !env.BETTER_AUTH_URL ||
    !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*\/?$/i.test(
      env.BETTER_AUTH_URL,
    )
  ) {
    throw invalid();
  }
  let url: URL;
  try {
    url = new URL(env.BETTER_AUTH_URL);
  } catch {
    throw invalid();
  }
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    /(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid)$/i.test(
      url.hostname,
    ) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw invalid();
  }
  return url;
}

export function getAuthBaseURLFallback(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const selfHostedOrigin = getSelfHostedAuthOrigin(env);
  if (selfHostedOrigin) return selfHostedOrigin.origin;
  if (env.BETTER_AUTH_URL) {
    return env.BETTER_AUTH_URL;
  }
  if (env.NEXT_PUBLIC_SITE_URL) {
    return env.NEXT_PUBLIC_SITE_URL;
  }
  if (env.VERCEL_URL) {
    return `https://${env.VERCEL_URL}`;
  }
  return undefined;
}

export function getAllowedAuthHosts(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const selfHostedOrigin = getSelfHostedAuthOrigin(env);
  if (selfHostedOrigin) return [selfHostedOrigin.host];

  // In Vercel production, pin OAuth host resolution to the canonical
  // BETTER_AUTH_URL host (e.g. entry-agents.dev) so requests arriving on
  // www. or *.vercel.app aliases never send unregistered redirect_uri values
  // to Google, Vercel, or GitHub OAuth.
  if (env.VERCEL_ENV === "production" && env.BETTER_AUTH_URL) {
    const canonicalHost = normalizeHost(env.BETTER_AUTH_URL);
    if (canonicalHost) {
      return [canonicalHost];
    }
  }

  const hosts = new Set<string>([
    "localhost:3000",
    "localhost:*",
    "127.0.0.1:3000",
    "127.0.0.1:*",
  ]);

  for (const value of [
    env.BETTER_AUTH_URL,
    env.NEXT_PUBLIC_SITE_URL,
    env.VERCEL_URL,
    env.VERCEL_BRANCH_URL,
    env.NEXT_PUBLIC_VERCEL_URL,
    env.VERCEL_PROJECT_PRODUCTION_URL,
    env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL,
  ]) {
    const host = normalizeHost(value);
    if (!host) {
      continue;
    }

    hosts.add(host);

    const wildcardPattern = getWildcardHostPattern(host);
    if (wildcardPattern) {
      hosts.add(wildcardPattern);
    }
  }

  return [...hosts];
}
