import { describe, expect, test } from "bun:test";
import {
  buildFixPrompt,
  canDraftReviewFix,
  parseReviewFixQuery,
  reviewFixDraftHref,
  selectReviewFixFindings,
} from "./fix-draft";

const head = "a".repeat(40);
const findings = [
  {
    severity: "high" as const,
    title: "Auth race",
    description: "Lock before writing.",
  },
  {
    severity: "low" as const,
    title: "Test missing",
    description: "Add regression.",
  },
];
const run = { status: "completed", chatId: "chat1", headSha: head, findings };
const selection = {
  runId: "run1",
  chatId: "chat1",
  findingIndex: 1,
  expectedHeadSha: head,
};

describe("review fix scope", () => {
  test("only truly completed reviews with findings and a valid SHA are eligible", () => {
    expect(canDraftReviewFix(run)).toBe(true);
    for (const status of ["queued", "running", "failed", "cancelled"]) {
      expect(canDraftReviewFix({ ...run, status })).toBe(false);
    }
    expect(canDraftReviewFix({ ...run, findings: [] })).toBe(false);
    expect(canDraftReviewFix({ ...run, headSha: "manual-123" })).toBe(false);
    expect(canDraftReviewFix({ ...run, chatId: null })).toBe(false);
  });
  test("selected finding is exact; invalid index never broadens to all", () => {
    expect(selectReviewFixFindings(run, selection)).toEqual([findings[1]]);
    expect(
      selectReviewFixFindings(run, { ...selection, findingIndex: 5 }),
    ).toBeNull();
    expect(
      selectReviewFixFindings(run, { ...selection, chatId: "wrong" }),
    ).toBeNull();
    expect(
      selectReviewFixFindings(run, {
        ...selection,
        expectedHeadSha: "b".repeat(40),
      }),
    ).toBeNull();
    expect(
      selectReviewFixFindings(run, { runId: "run1", chatId: "chat1" }),
    ).toEqual(findings);
  });
  test("reject malformed index, revision and unrelated chat query", () => {
    for (const query of [
      "findingIndex=1junk&chatId=chat1",
      "findingIndex=-1&chatId=chat1",
      "findingIndex=30&chatId=chat1",
      "findingIndex=1",
      "chatId=chat1&expectedHeadSha=oops",
    ]) {
      expect(
        parseReviewFixQuery(new URLSearchParams(query), "run1"),
      ).toBeNull();
    }
    expect(
      parseReviewFixQuery(
        new URLSearchParams(
          "reviewChatId=chat1&findingIndex=1&expectedHeadSha=" + head,
        ),
        "run1",
      ),
    ).toEqual(selection);
  });
  test("draft link carries scope only, not review findings or prompt", () => {
    const draft = {
      selection,
      repoOwner: "owner",
      repoName: "repo",
      branch: "fix/foo",
      prNumber: 42,
      findings: [findings[1]!],
      prompt: "private findings text",
    };
    const href = reviewFixDraftHref(draft);
    const url = new URL(href, "https://entry-agents.dev");
    expect(url.pathname).toBe("/chats");
    expect(url.searchParams.get("reviewFixRunId")).toBe("run1");
    expect(url.searchParams.get("branch")).toBe("fix/foo");
    expect(href).not.toContain("private");
    const prompt = buildFixPrompt(draft);
    expect(prompt).toContain(head);
    expect(prompt).toContain("Test missing");
    expect(prompt).not.toContain("Auth race");
    expect(prompt).toContain("Do not push");
  });
});
