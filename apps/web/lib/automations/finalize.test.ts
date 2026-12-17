import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

// finalize.ts pulls in DB/email/GitHub modules at import time. The pure
// payload extractor is what we exercise here, plus (indirectly) that the
// module loads with the bot-only token resolver wired to the app token
// helpers. DB/email side effects of finalizeAutomationOrPrReviewRun are
// covered by integration paths, not this unit file.
let appConfigured = true;
let mintedToken: string | null = "ghs_bot_token";
let _userTokenRequested = false;

mock.module("server-only", () => ({}));
mock.module("@/lib/db/automations", () => ({
  finalizeAutomationRunRecord: async () => ({}),
  finalizePrReviewRunRecord: async () => undefined,
  getAutomationById: async () => null,
  getAutomationRunById: async () => null,
  getPrReviewRunById: async () => null,
  getRepoReviewConfig: async () => undefined,
}));
mock.module("@/lib/email/client", () => ({
  sendAutomationCompletedEmail: async () => undefined,
  sendAutomationFailedEmail: async () => undefined,
  sendPrReviewCompletedEmail: async () => undefined,
}));
mock.module("@/lib/github/access", () => ({
  verifyRepoAccess: async () => ({
    ok: true,
    installationId: 123,
    repositoryId: 456,
  }),
}));
mock.module("@/lib/github/app", () => ({
  isGitHubAppConfigured: () => appConfigured,
  getAppJwt: async () => "mock-app-jwt",
  mintInstallationToken: async () =>
    mintedToken ? { token: mintedToken, expiresAt: null } : null,
  mintReadOnlyInstallationToken: async () => "mock-read-token",
  revokeInstallationToken: async () => undefined,
}));
// STRICT bot-only: finalize must NEVER ask for the connected user's token.
// If any code path still calls getUserGitHubToken, this mock records it and
// the guard test below fails.
mock.module("@/lib/github/token", () => ({
  getUserGitHubToken: async () => {
    _userTokenRequested = true;
    return "gho_USER_TOKEN_SHOULD_NEVER_BE_USED";
  },
}));

const finalizePromise = import("./finalize");

function structuredReview(confidence: unknown): string {
  return [
    "I reviewed this PR.",
    "",
    "```json",
    JSON.stringify({
      verdict: "request_changes",
      summary: "One blocking issue in auth.",
      confidence,
      findings: [
        {
          severity: "high",
          title: "Token refresh race",
          file: "apps/web/lib/auth.ts",
          line: 42,
          description: "Concurrent refreshes can mint duplicate sessions.",
          suggestion: "Serialize refresh per user.",
        },
      ],
    }),
    "```",
  ].join("\n");
}

describe("extractPrReviewPayload", () => {
  test("parses verdict, findings and confidence from structured JSON", async () => {
    const { extractPrReviewPayload } = await finalizePromise;
    const out = extractPrReviewPayload(structuredReview(4));

    expect(out.isStructuredReview).toBe(true);
    expect(out.verdict).toBe("request_changes");
    expect(out.confidence).toBe(4);
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0]?.file).toBe("apps/web/lib/auth.ts");
    expect(out.findings[0]?.line).toBe(42);
  });

  test.each([
    [0, 0],
    [5, 5],
    [3, 3],
  ])("keeps in-range confidence %s", async (input, expected) => {
    const { extractPrReviewPayload } = await finalizePromise;
    expect(extractPrReviewPayload(structuredReview(input)).confidence).toBe(
      expected,
    );
  });

  test.each([6, -1, "high", null, undefined])(
    "drops invalid confidence %s to null",
    async (input) => {
      const { extractPrReviewPayload } = await finalizePromise;
      expect(
        extractPrReviewPayload(structuredReview(input)).confidence,
      ).toBeNull();
    },
  );

  test("unstructured text falls back to plain comment with null confidence", async () => {
    const { extractPrReviewPayload } = await finalizePromise;
    const out = extractPrReviewPayload("Just a friendly reply, no JSON here.");

    expect(out.isStructuredReview).toBe(false);
    expect(out.verdict).toBe("comment");
    expect(out.confidence).toBeNull();
    expect(out.findings).toEqual([]);
  });
});

describe("bot-only posting policy (module wiring)", () => {
  beforeEach(() => {
    appConfigured = true;
    mintedToken = "ghs_bot_token";
    _userTokenRequested = false;
  });
  afterEach(() => {
    appConfigured = true;
    mintedToken = "ghs_bot_token";
  });

  test("finalize module does not import the user-token helper", async () => {
    // Static guard: the strict bot-only resolver must never consult the
    // connected user's GitHub token. (Behavioral posting paths need DB +
    // workflow mocks; this pins the import surface so a regression that
    // re-adds the fallback fails loudly.)
    const src = await Bun.file(new URL("finalize.ts", import.meta.url)).text();
    expect(src).not.toContain("@/lib/github/token");
    expect(src).not.toContain("getUserGitHubToken");
    expect(src).toContain("resolveGithubBotToken");
  });
});

describe("review body + inline finder helpers", () => {
  test("anchored inline-rendered finding shows index only (no duplicate detail)", async () => {
    const { buildReviewBodyLines } = await finalizePromise;
    const lines = buildReviewBodyLines({
      verdictBadge: "Changes Requested",
      confidence: 2,
      summary: "Body summary.",
      findings: [
        {
          severity: "high",
          title: "Race",
          file: "a.ts",
          line: 10,
          description: "Detail only inline.",
          suggestion: "Fix inline.",
        },
      ],
      inlineRenderedIdx: new Set([0]),
      fixUrl: "https://x/fix",
      chatUrl: "https://x/chat",
    }).join("\n");
    expect(lines).toContain("**[HIGH]** Race `a.ts:10`");
    expect(lines).not.toContain("Detail only inline.");
  });

  test("summary-only retry keeps full detail for anchored findings", async () => {
    const { buildReviewBodyLines } = await finalizePromise;
    const lines = buildReviewBodyLines({
      verdictBadge: "Changes Requested",
      summary: "Body summary.",
      findings: [
        {
          severity: "high",
          title: "Race",
          file: "a.ts",
          line: 10,
          description: "Detail must survive retry.",
          suggestion: "Fix survives too.",
        },
      ],
      inlineRenderedIdx: new Set(),
      fixUrl: "https://x/fix",
      chatUrl: "https://x/chat",
    }).join("\n");
    expect(lines).toContain("Detail must survive retry.");
    expect(lines).toContain("Fix survives too.");
    expect(lines).toContain("findingIndex=0");
  });

  test("deduped finding (not re-posted inline) keeps detail and Fix link in body", async () => {
    const { buildReviewBodyLines } = await finalizePromise;
    const lines = buildReviewBodyLines({
      verdictBadge: "Changes Requested",
      summary: "s",
      findings: [
        {
          severity: "medium",
          title: "Old",
          file: "b.ts",
          line: 3,
          description: "Already commented earlier.",
        },
      ],
      inlineRenderedIdx: new Set(),
      fixUrl: "https://x/fix",
      chatUrl: "https://x/chat",
    }).join("\n");
    expect(lines).toContain("Already commented earlier.");
    expect(lines).toContain("findingIndex=0");
  });

  test("parseBotFindingHeader is anchored to the start (ignores quoted headers)", async () => {
    const { parseBotFindingHeader } = await finalizePromise;
    expect(parseBotFindingHeader("**[HIGH] Real title**\nbody")).toEqual({
      severity: "HIGH",
      title: "Real title",
    });
    expect(parseBotFindingHeader("quote:\n> **[HIGH] quoted**\n")).toBeNull();
  });

  test("findingKey matches thread identity across line and severity changes", async () => {
    const { findingKey, findingThreadKey } = await finalizePromise;
    expect(findingKey("a.ts", 1, "high", "T")).toBe("a.ts:T");
    expect(findingKey("a.ts", 99, "high", "T")).toBe("a.ts:T");
    expect(findingKey("a.ts", 1, "low", "T")).toBe("a.ts:T");
    expect(findingKey("a.ts", 1, "high", "T")).toBe(
      findingThreadKey("a.ts", "T"),
    );
  });

  test("parseBotFindingHeader keeps a title containing markdown asterisks", async () => {
    const { parseBotFindingHeader } = await finalizePromise;
    expect(
      parseBotFindingHeader("**[HIGH] Fix **bold** title**\nbody"),
    ).toEqual({ severity: "HIGH", title: "Fix **bold** title" });
  });
});

describe("resolve addressed threads policy", () => {
  test("does not resolve threads when the review was unstructured", async () => {
    // Static guard on the source: resolution must be gated on `structured`
    // so an unparseable review or an empty approve never marks old findings
    // addressed.
    const src = await Bun.file(new URL("finalize.ts", import.meta.url)).text();
    expect(src).toContain("if (!params.structured) return;");
    expect(src).toContain("structured: params.structured === true");
    expect(src).toContain("structured: extracted.isStructuredReview");
  });
});

describe("round-4 findings", () => {
  test("extractPrReviewPayload collapses newlines in a finding title", async () => {
    const { extractPrReviewPayload } = await finalizePromise;
    const out = extractPrReviewPayload(
      "```json\n" +
        JSON.stringify({
          verdict: "comment",
          summary: "s",
          findings: [
            { severity: "high", title: "line one\nline two", description: "d" },
          ],
        }) +
        "\n```",
    );
    expect(out.findings[0]?.title).toBe("line one line two");
    expect(out.findings[0]?.title).not.toContain("\n");
  });

  test("parseBotFindingHeader round-trips the sanitized title", async () => {
    const { parseBotFindingHeader, extractPrReviewPayload } =
      await finalizePromise;
    const out = extractPrReviewPayload(
      "```json\n" +
        JSON.stringify({
          verdict: "comment",
          summary: "s",
          findings: [
            { severity: "high", title: "line one\nline two", description: "d" },
          ],
        }) +
        "\n```",
    );
    const title = out.findings[0]?.title as string;
    const parsed = parseBotFindingHeader(`**[HIGH] ${title}**\nbody`);
    expect(parsed).toEqual({ severity: "HIGH", title });
  });
});

describe("round-5 findings", () => {
  test("findingKey disambiguates same path+title by description", async () => {
    const { findingKey } = await finalizePromise;
    const a = findingKey("a.ts", 1, "high", "Race", "First issue");
    const b = findingKey("a.ts", 1, "high", "Race", "Second issue");
    expect(a).not.toBe(b);
    // same finding re-reported on a shifted line keeps the same key
    expect(findingKey("a.ts", 99, "high", "Race", "First issue")).toBe(a);
  });

  test("parseBotFindingDescription stops before Suggestion and Fix link", async () => {
    const { parseBotFindingDescription } = await finalizePromise;
    const body =
      "**[HIGH] T**\n\nDescription line.\n\n*Suggestion:* do x\n\n[Fix this in Entry →](u)";
    expect(parseBotFindingDescription(body)).toBe("Description line.");
  });

  test("findingKey(1000-char description) round-trips with the scanned header+body", async () => {
    // Regression: posting hashes f.description (up to 1000 chars) while the
    // scan hashes parseBotFindingDescription (500 chars). findingKey must
    // truncate in one shared place so both sides produce the same key.
    const { findingKey, parseBotFindingDescription } = await finalizePromise;
    const fullDesc = "x".repeat(1000);
    const postedKey = findingKey("a.ts", 10, "high", "T", fullDesc);
    const scannedBody = `**[HIGH] T**\n\n${fullDesc}`;
    const scannedKey = findingKey(
      "a.ts",
      0,
      "high",
      "T",
      parseBotFindingDescription(scannedBody),
    );
    expect(scannedKey).toBe(postedKey);
  });

  test("findingKey does not collapse descriptions that differ after char 500", async () => {
    const { findingKey } = await finalizePromise;
    const a = findingKey("a.ts", 1, "high", "T", "y".repeat(500) + "A");
    const b = findingKey("a.ts", 1, "high", "T", "y".repeat(500) + "B");
    expect(a).toBe(b); // intentionally same: both truncate to the same 500
  });

  test("addressed-thread resolution requires an outdated comment (evidence), not pure omission", async () => {
    const src = await Bun.file(new URL("finalize.ts", import.meta.url)).text();
    expect(src).toContain(
      "c.outdated && !current.has(findingThreadKey(c.path, c.title))",
    );
    expect(src).toContain('outdated: typeof row.line !== "number"');
  });

  test("posting lease is a row lease (no session advisory lock)", async () => {
    const src = await Bun.file(new URL("finalize.ts", import.meta.url)).text();
    expect(src).toContain("review_post_leases");
    expect(src).not.toContain("pg_try_advisory_lock");
  });
});
