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

  test("findingKey includes line, ignores severity/description; threadKey is looser", async () => {
    const { findingKey, findingThreadKey } = await finalizePromise;
    expect(findingKey("a.ts", 1, "high", "T")).toBe("a.ts:t:1");
    expect(findingKey("a.ts", 99, "high", "T")).toBe("a.ts:t:99");
    expect(findingKey("a.ts", 1, "low", "T")).toBe("a.ts:t:1");
    expect(findingKey("a.ts", 1, "high", "T")).not.toBe(
      findingKey("a.ts", 2, "high", "T"),
    );
    expect(findingThreadKey("a.ts", "T")).toBe("a.ts:t");
  });

  test("existingCommentMatchesFinding distinguishes same-title findings at different lines", async () => {
    const { existingCommentMatchesFinding } = await finalizePromise;
    const current = {
      path: "a.ts",
      line: 10,
      title: "Missing error handling",
      outdated: false,
    };
    const outdated = { ...current, outdated: true, line: 0 };
    const finding = { file: "a.ts", line: 10, title: "Missing error handling" };
    expect(existingCommentMatchesFinding(current, finding)).toBe(true);
    expect(
      existingCommentMatchesFinding(current, { ...finding, line: 25 }),
    ).toBe(false);
    // Outdated comments shifted lines, so path+title still dedupes.
    expect(
      existingCommentMatchesFinding(outdated, { ...finding, line: 25 }),
    ).toBe(true);
    expect(
      existingCommentMatchesFinding(current, {
        ...finding,
        title: "Completely unrelated concern about auth tokens",
      }),
    ).toBe(false);
  });

  test("parseBotFindingHeader keeps a title containing markdown asterisks", async () => {
    const { parseBotFindingHeader } = await finalizePromise;
    expect(
      parseBotFindingHeader("**[HIGH] Fix **bold** title**\nbody"),
    ).toEqual({ severity: "HIGH", title: "Fix **bold** title" });
  });
});

describe("resolve addressed threads policy", () => {
  test("selectAddressedComments: never resolves on an unstructured review", async () => {
    const { selectAddressedComments } = await finalizePromise;
    const c = {
      id: 1,
      path: "a.ts",
      line: 0,
      body: "",
      severity: "HIGH",
      title: "Race",
      key: "a.ts:race",
      outdated: true,
    };
    expect(
      selectAddressedComments({
        existing: [c],
        currentFindings: [],
        structured: false,
        verdict: "comment",
      }),
    ).toEqual([]);
  });

  test("selectAddressedComments: approve/comment with zero findings resolves nothing", async () => {
    const { selectAddressedComments } = await finalizePromise;
    const c = {
      id: 1,
      path: "a.ts",
      line: 0,
      body: "",
      severity: "HIGH",
      title: "Race",
      key: "a.ts:race",
      outdated: true,
    };
    expect(
      selectAddressedComments({
        existing: [c],
        currentFindings: [],
        structured: true,
        verdict: "approve",
      }),
    ).toEqual([]);
    expect(
      selectAddressedComments({
        existing: [c],
        currentFindings: [],
        structured: true,
        verdict: "comment",
      }),
    ).toEqual([]);
  });

  test("selectAddressedComments: resolves an outdated, no-longer-reported finding when the review has other findings", async () => {
    const { selectAddressedComments } = await finalizePromise;
    const c = {
      id: 1,
      path: "a.ts",
      line: 0,
      body: "",
      severity: "HIGH",
      title: "Race",
      key: "a.ts:race",
      outdated: true,
    };
    const other = {
      severity: "medium" as const,
      title: "Null check",
      file: "b.ts",
      line: 3,
      description: "d",
    };
    const out = selectAddressedComments({
      existing: [c],
      currentFindings: [other],
      structured: true,
      verdict: "request_changes",
    });
    expect(out).toHaveLength(1);
  });

  test("selectAddressedComments: keeps thread open for a reworded finding or a non-outdated line", async () => {
    const { selectAddressedComments } = await finalizePromise;
    const c = {
      id: 1,
      path: "a.ts",
      line: 0,
      body: "",
      severity: "HIGH",
      title: "Race condition in token refresh",
      key: "k",
      outdated: true,
    };
    const reworded = {
      severity: "high" as const,
      title: "race condition in the token refresh path",
      file: "a.ts",
      line: 5,
      description: "d",
    };
    expect(
      selectAddressedComments({
        existing: [c],
        currentFindings: [reworded],
        structured: true,
        verdict: "request_changes",
      }),
    ).toEqual([]);
    const notOutdated = { ...c, outdated: false };
    expect(
      selectAddressedComments({
        existing: [notOutdated],
        currentFindings: [
          {
            severity: "low",
            title: "Other",
            file: "b.ts",
            line: 1,
            description: "d",
          },
        ],
        structured: true,
        verdict: "request_changes",
      }),
    ).toEqual([]);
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
  test("findingKey is stable across description rewording and severity, distinct by line", async () => {
    const { findingKey } = await finalizePromise;
    const a = findingKey("a.ts", 1, "high", "Race condition", "First wording");
    const b = findingKey("a.ts", 1, "high", "Race condition", "Reworded text");
    expect(a).toBe(b); // rewording must NOT re-post a duplicate
    expect(
      findingKey("a.ts", 1, "low", "Race condition", "First wording"),
    ).toBe(a);
    expect(
      findingKey("a.ts", 99, "high", "Race condition", "First wording"),
    ).not.toBe(a);
  });

  test("parseBotFindingDescription stops before Suggestion and Fix link", async () => {
    const { parseBotFindingDescription } = await finalizePromise;
    const body =
      "**[HIGH] T**\n\nDescription line.\n\n*Suggestion:* do x\n\n[Fix this in Entry →](u)";
    expect(parseBotFindingDescription(body)).toBe("Description line.");
  });

  test("long descriptions never affect the dedupe key (no 500-char mismatch)", async () => {
    const { findingKey } = await finalizePromise;
    const fullDesc = "x".repeat(1000);
    expect(findingKey("a.ts", 10, "high", "T", fullDesc)).toBe(
      findingKey("a.ts", 10, "high", "T", fullDesc.slice(0, 500)),
    );
  });

  test("addressed-thread resolution requires an outdated comment + fuzzy no-longer-reported", async () => {
    const src = await Bun.file(new URL("finalize.ts", import.meta.url)).text();
    expect(src).toContain("if (!c.outdated) return false;");
    expect(src).toContain("titlesSimilar(f.title, c.title)");
    expect(src).toContain('outdated: typeof row.line !== "number"');
  });

  test("titlesSimilar matches reworded titles but not unrelated ones", async () => {
    const { titlesSimilar } = await finalizePromise;
    expect(
      titlesSimilar(
        "Race condition in token refresh",
        "race condition in the token refresh path",
      ),
    ).toBe(true);
    expect(
      titlesSimilar(
        "Race condition in token refresh",
        "Missing null check on user",
      ),
    ).toBe(false);
  });

  test("posting lease is a row lease (no session advisory lock)", async () => {
    const src = await Bun.file(new URL("finalize.ts", import.meta.url)).text();
    expect(src).toContain("review_post_leases");
    expect(src).not.toContain("pg_try_advisory_lock");
  });
});

describe("round-9 findings", () => {
  test("non-Latin titles normalize to distinct stable hashes (not empty)", async () => {
    const { normalizeFindingTitle, findingKey } = await finalizePromise;
    const a = normalizeFindingTitle("修复认证竞态");
    const b = normalizeFindingTitle("空指针检查");
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBeGreaterThan(0);
    expect(a).not.toBe(b);
    expect(findingKey("a.ts", 1, "high", "修复认证竞态")).not.toBe(
      findingKey("a.ts", 1, "high", "空指针检查"),
    );
  });

  test("findings with empty/whitespace titles are dropped at extraction", async () => {
    const { extractPrReviewPayload } = await finalizePromise;
    const out = extractPrReviewPayload(
      "```json\n" +
        JSON.stringify({
          verdict: "comment",
          summary: "s",
          findings: [
            { severity: "high", title: "   ", description: "d" },
            { severity: "high", title: "Real", description: "d" },
          ],
        }) +
        "\n```",
    );
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0]?.title).toBe("Real");
  });
});

describe("round-10 findings", () => {
  test("sanitizeBotText neutralizes HTML, autolinks and closing bold", async () => {
    const { sanitizeBotText } = await finalizePromise;
    const out = sanitizeBotText(
      "Bad **title** ](https://evil) <script>x</script>",
    );
    expect(out).not.toContain("**");
    expect(out).not.toContain("](");
    expect(out).not.toContain("<");
    expect(out).not.toContain(">");
  });

  test("titlesSimilar is symmetric and does not over-match short titles", async () => {
    const { titlesSimilar } = await finalizePromise;
    const a = "Race condition in token refresh path";
    const b = "race condition in the token refresh path";
    expect(titlesSimilar(a, b)).toBe(titlesSimilar(b, a));
    expect(titlesSimilar("Race", "Race condition in token refresh")).toBe(
      false,
    );
  });

  test("selectAddressedComments: unanchored findings never resolve outdated threads", async () => {
    const { selectAddressedComments } = await finalizePromise;
    const c = {
      id: 1,
      path: "a.ts",
      line: 0,
      body: "",
      severity: "HIGH",
      title: "Race",
      key: "k",
      outdated: true,
    };
    const unanchored = {
      severity: "high" as const,
      title: "Other",
      description: "d",
    };
    expect(
      selectAddressedComments({
        existing: [c],
        currentFindings: [unanchored],
        structured: true,
        verdict: "request_changes",
      }),
    ).toEqual([]);
  });
});

describe("round-12 findings", () => {
  test("busy lease skips posting inside try/finally; lost lease aborts; prior Addressed replies are detected", async () => {
    const { hasBotAddressedReply } = await finalizePromise;
    expect(
      hasBotAddressedReply(
        [
          {
            author: { login: "entry-agents[bot]" },
            body: "Addressed in abc1234",
          },
        ],
        "entry-agents[bot]",
      ),
    ).toBe(true);
    expect(
      hasBotAddressedReply(
        [{ author: { login: "entry-agents[bot]" }, body: "just a comment" }],
        "entry-agents[bot]",
      ),
    ).toBe(false);
    expect(
      hasBotAddressedReply(
        [{ author: { login: "someone" }, body: "Addressed in abc1234" }],
        "entry-agents[bot]",
      ),
    ).toBe(false);
    expect(hasBotAddressedReply([], undefined)).toBe(false);

    const src = await Bun.file(new URL("finalize.ts", import.meta.url)).text();
    expect(src).toContain("!lease.acquired &&");
    expect(src).toContain("!params.isMentionCustomTask &&");
    expect(src).toContain(
      "delete from review_post_leases where expires_at < now()",
    );
    expect(src).toContain('code !== "42P07"');
    expect(src).toContain('code !== "23505"');
    expect(src).toContain(
      "Posting lease lost before review POST; aborting post",
    );
  });

  test("0095_snapshot.json chains off 0094 and defines review_post_leases", async () => {
    const s94 = JSON.parse(
      await Bun.file(
        new URL("../db/migrations/meta/0094_snapshot.json", import.meta.url),
      ).text(),
    ) as { id: string };
    const s95 = JSON.parse(
      await Bun.file(
        new URL("../db/migrations/meta/0095_snapshot.json", import.meta.url),
      ).text(),
    ) as {
      prevId: string;
      tables: Record<
        string,
        {
          columns: Record<
            string,
            { type: string; notNull: boolean; primaryKey: boolean }
          >;
        }
      >;
    };
    expect(s95.prevId).toBe(s94.id);
    const tbl = s95.tables["public.review_post_leases"];
    expect(tbl).toBeDefined();
    expect(tbl?.columns.key).toMatchObject({
      type: "text",
      primaryKey: true,
      notNull: true,
    });
    expect(tbl?.columns.expires_at).toMatchObject({
      type: "timestamp with time zone",
      notNull: true,
    });
    expect(tbl?.columns.owner).toMatchObject({ type: "text", notNull: true });
  });
});

describe("round-14 findings", () => {
  test("buildReviewBodyLines sanitizes summary and file path markdown", async () => {
    const { buildReviewBodyLines } = await finalizePromise;
    const lines = buildReviewBodyLines({
      verdictBadge: "Comment",
      summary: "Injected <script>alert(1)</script> **bold** ](https://evil)",
      findings: [
        {
          severity: "high",
          title: "T",
          file: "a`b\nc.ts",
          line: 5,
          description: "d",
        },
      ],
      inlineRenderedIdx: new Set(),
      fixUrl: "https://x/fix",
      chatUrl: "https://x/chat",
    }).join("\n");
    expect(lines).not.toContain("<script>");
    expect(lines).not.toContain("](https://evil)");
    expect(lines).not.toContain("a`b");
    expect(lines).toContain("abc.ts:5");
  });

  test("schema.ts defines reviewPostLeases matching migration 0095", async () => {
    const schema = await Bun.file(
      new URL("../db/schema.ts", import.meta.url),
    ).text();
    expect(schema).toContain('pgTable("review_post_leases"');
    expect(schema).toContain('text("key").primaryKey()');
    expect(schema).toContain('timestamp("expires_at", { withTimezone: true })');
  });

  test("posting lease key is commit-scoped", async () => {
    const src = await Bun.file(new URL("finalize.ts", import.meta.url)).text();
    expect(src).toContain(`:\${commitScope}`);
    expect(src).toContain("shared");
  });
});
