import { describe, expect, test } from "bun:test";
import { getAllowedAuthHosts, getAuthBaseURLFallback } from "./host-config";

describe("auth host config", () => {
  test("includes localhost wildcards and Vercel preview/branch/site hosts", () => {
    const hosts = getAllowedAuthHosts({
      NODE_ENV: "production",
      BETTER_AUTH_URL: "https://app.example.com",
      NEXT_PUBLIC_SITE_URL: "https://site.example.com",
      VERCEL_URL: "entry-agents-abc.vercel.app",
      VERCEL_BRANCH_URL: "entry-agents-git-main.vercel.app",
      NEXT_PUBLIC_VERCEL_URL: "entry-agents-pub.vercel.app",
      VERCEL_PROJECT_PRODUCTION_URL: "entry.sh",
    } as unknown as NodeJS.ProcessEnv);

    expect(hosts).toContain("localhost:3000");
    expect(hosts).toContain("localhost:*");
    expect(hosts).toContain("127.0.0.1:*");
    expect(hosts).toContain("app.example.com");
    expect(hosts).toContain("site.example.com");
    expect(hosts).toContain("entry-agents-abc.vercel.app");
    expect(hosts).toContain("entry-agents-git-main.vercel.app");
    expect(hosts).toContain("entry-agents-pub.vercel.app");
    expect(hosts).toContain("entry.sh");
    expect(hosts).toContain("*.entry.sh");
  });

  test("resolves fallback URL in priority order BETTER_AUTH_URL -> NEXT_PUBLIC_SITE_URL -> VERCEL_URL", () => {
    expect(
      getAuthBaseURLFallback({
        NODE_ENV: "production",
        BETTER_AUTH_URL: "https://auth.example.com",
        NEXT_PUBLIC_SITE_URL: "https://site.example.com",
        VERCEL_URL: "preview.vercel.app",
      } as unknown as NodeJS.ProcessEnv),
    ).toBe("https://auth.example.com");

    expect(
      getAuthBaseURLFallback({
        NODE_ENV: "production",
        NEXT_PUBLIC_SITE_URL: "https://site.example.com",
        VERCEL_URL: "preview.vercel.app",
      } as unknown as NodeJS.ProcessEnv),
    ).toBe("https://site.example.com");

    expect(
      getAuthBaseURLFallback({
        NODE_ENV: "production",
        VERCEL_URL: "preview.vercel.app",
      } as unknown as NodeJS.ProcessEnv),
    ).toBe("https://preview.vercel.app");
  });

  test("pins allowedHosts to canonical BETTER_AUTH_URL in Vercel production", () => {
    const hosts = getAllowedAuthHosts({
      NODE_ENV: "production",
      VERCEL_ENV: "production",
      BETTER_AUTH_URL: "https://entry-agents.dev",
      VERCEL_URL: "entry-agents-abc.vercel.app",
      VERCEL_PROJECT_PRODUCTION_URL: "www.entry-agents.dev",
    } as unknown as NodeJS.ProcessEnv);

    expect(hosts).toEqual(["entry-agents.dev"]);
  });
});

describe("self-host production canonical auth origin", () => {
  const env = {
    NODE_ENV: "production",
    ENTRY_WORKFLOW_BACKEND: "postgres",
    BETTER_AUTH_URL: "https://entry-agents.dev",
    NEXT_PUBLIC_SITE_URL: "https://other.example.com",
    VERCEL_URL: "stale.vercel.app",
  } as NodeJS.ProcessEnv;

  test("pins canonical host without trusting preview, alias or localhost", () => {
    expect(getAllowedAuthHosts(env)).toEqual(["entry-agents.dev"]);
    expect(getAuthBaseURLFallback(env)).toBe("https://entry-agents.dev");
  });

  test("requires valid explicit HTTPS origin; never expands on failure", () => {
    for (const origin of [
      undefined,
      "not-a-url",
      "http://entry-agents.dev",
      "https://*.entry-agents.dev",
      "https://localhost",
      "https://127.0.0.1",
      "https://[::1]",
      "https://service.internal",
      "https://service.localhost",
      "https://entry-agents.dev:8443",
      "https://entry-agents.dev\\",
      "https://entry-agents.dev?",
      "https://entry-agents.dev#",
      "https://user:pass@entry-agents.dev",
      "https://entry-agents.dev/something",
      "https://entry-agents.dev?spoof=true",
      "https://entry-agents.dev/#fragment",
    ]) {
      const invalid = { ...env, BETTER_AUTH_URL: origin };
      expect(() => getAllowedAuthHosts(invalid)).toThrow(
        "canonical HTTPS BETTER_AUTH_URL",
      );
      expect(() => getAuthBaseURLFallback(invalid)).toThrow(
        "canonical HTTPS BETTER_AUTH_URL",
      );
    }
  });
});
