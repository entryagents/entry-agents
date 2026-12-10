import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as realLibGeneratePrHelpers from "@/app/api/generate-pr/_lib/generate-pr-helpers";

mock.module("server-only", () => ({}));

const originalVercelUrl = process.env.VERCEL_URL;
const originalVercelEnv = process.env.VERCEL_ENV;
const originalProductionUrl =
  process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL;

function restoreEnv() {
  if (originalVercelUrl === undefined) {
    delete process.env.VERCEL_URL;
  } else {
    process.env.VERCEL_URL = originalVercelUrl;
  }

  if (originalVercelEnv === undefined) {
    delete process.env.VERCEL_ENV;
  } else {
    process.env.VERCEL_ENV = originalVercelEnv;
  }

  if (originalProductionUrl === undefined) {
    delete process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL;
  } else {
    process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL =
      originalProductionUrl;
  }
}

mock.module("@/app/api/generate-pr/_lib/generate-pr-helpers", () => ({
  ...realLibGeneratePrHelpers,
  getConversationContext: async () => "",
}));

const prContentModulePromise = import("./pr-content");

describe("pr-content", () => {
  beforeEach(() => {
    restoreEnv();
  });

  afterEach(() => {
    restoreEnv();
  });

  test("resolvePullRequestContextSection returns the clean entry-agents.dev footer", async () => {
    const { ENTRY_AGENTS_PR_FOOTER, resolvePullRequestContextSection } =
      await prContentModulePromise;

    const section = await resolvePullRequestContextSection({
      sessionId: "session-1",
      appBaseUrl: "https://entry-agents.dev",
    });

    expect(section).toBe(ENTRY_AGENTS_PR_FOOTER);
    expect(section).toBe(
      '<sub>Built by <a href="https://entry-agents.dev">entry-agents.dev</a> - an autonomous coding agent. Curious how it works? <a href="https://entry-agents.dev">Take a look</a>.</sub>',
    );
  });

  test("resolvePullRequestAppBaseUrl prefers the active deployment url", async () => {
    const { resolvePullRequestAppBaseUrl } = await prContentModulePromise;

    process.env.VERCEL_URL = "preview-openharness.vercel.app";
    process.env.VERCEL_ENV = "preview";
    process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL = "openharness.dev";

    expect(resolvePullRequestAppBaseUrl()).toBe(
      "https://preview-openharness.vercel.app",
    );

    delete process.env.VERCEL_URL;
    process.env.VERCEL_ENV = "production";

    expect(resolvePullRequestAppBaseUrl()).toBe("https://openharness.dev");
  });

  test("appendPullRequestContextSection appends the footer once after a horizontal rule", async () => {
    const { ENTRY_AGENTS_PR_FOOTER, appendPullRequestContextSection } =
      await prContentModulePromise;

    const once = appendPullRequestContextSection(
      "## Summary\n\nInitial body\n",
      ENTRY_AGENTS_PR_FOOTER,
    );
    expect(once).toBe(`## Summary

Initial body

---

${ENTRY_AGENTS_PR_FOOTER}`);

    expect(appendPullRequestContextSection(once, ENTRY_AGENTS_PR_FOOTER)).toBe(
      once,
    );
  });
});
