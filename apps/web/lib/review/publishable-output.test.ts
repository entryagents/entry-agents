import { describe, expect, test } from "bun:test";
import {
  extractMentionReply,
  extractPrReviewPayload,
  extractReviewFinalText,
} from "./publishable-output";

const review = {
  verdict: "request_changes",
  summary: "An authentication race requires a fix.",
  confidence: 3,
  findings: [
    {
      severity: "high",
      title: "Race",
      file: "auth.ts",
      line: 4,
      description: "Both callers can update the row.",
      suggestion: "Use a transaction.",
    },
  ],
};
const block = (data: unknown) => "```json\n" + JSON.stringify(data) + "\n```";

describe("public review boundary", () => {
  test("progress-only output must not become a GitHub review", () => {
    const raw = "I'll inspect the repository. Let me examine the next file.";
    expect(extractPrReviewPayload(raw).isStructuredReview).toBe(false);
    expect(extractPrReviewPayload(raw).summary).toBe("");
    expect(extractMentionReply(raw)).toBeNull();
  });

  test("only the final tool-free step can publish, not progress, reasoning or tool output", () => {
    const raw = extractReviewFinalText([
      { type: "step-start" },
      { type: "text", text: "I'll inspect the private repository" },
      {
        type: "tool-github_read",
        output: "tool response that must stay private",
      },
      { type: "step-start" },
      { type: "reasoning", text: "private chain of thought" },
      { type: "text", text: block(review) },
    ]);
    const output = extractPrReviewPayload(raw);
    expect(output.isStructuredReview).toBe(true);
    expect(output.summary).toBe(review.summary);
    expect(raw).not.toContain("private chain of thought");
    expect(raw).not.toContain("I'll inspect");
    expect(JSON.stringify(output)).not.toContain("Internal narration");
  });

  test("reject output from a final step that still contains a tool call", () => {
    expect(
      extractReviewFinalText([
        { type: "step-start" },
        { type: "text", text: block(review) },
        { type: "tool-github_read" },
      ]),
    ).toBe("");
  });

  test("reject streaming text that has not finished", () => {
    expect(
      extractReviewFinalText([
        { type: "text", state: "streaming", text: block(review) },
      ]),
    ).toBe("");
  });

  test("missing or malformed JSON cannot fall back to an ordinary reply", () => {
    for (const raw of [
      "```json\n{oops}\n```",
      block({ verdict: "approve" }),
      block({ ...review, summary: "" }),
      block({ ...review, findings: null }),
      block({ ...review, verdict: "not-a-verdict" }),
      block(review) + "\nMore thinking",
    ]) {
      expect(extractPrReviewPayload(raw).isStructuredReview).toBe(false);
      expect(extractMentionReply(raw)).toBeNull();
    }
  });

  test("reject obvious reasoning or secret markers in payload fields", () => {
    for (const summary of [
      "<think>private</think>",
      "Use ghp_abcdefgh12345678901234567890",
      "-----BEGIN PRIVATE KEY-----",
      "<!-- internal comment -->",
    ]) {
      expect(
        extractPrReviewPayload(block({ ...review, summary }))
          .isStructuredReview,
      ).toBe(false);
      expect(extractMentionReply(block({ reply: summary }))).toBeNull();
    }
  });

  test("a custom mention publishes only the distinct reply payload", () => {
    expect(extractMentionReply(block({ reply: "Use a transaction." }))).toBe(
      "Use a transaction.",
    );
    expect(extractMentionReply(block(review))).toBeNull();
    expect(
      extractPrReviewPayload(block({ reply: "Use a transaction." }))
        .isStructuredReview,
    ).toBe(false);
  });

  test("multiple blocks and arbitrary narration are not publishable", () => {
    expect(
      extractPrReviewPayload(
        block({ verdict: "approve" }) + "\n" + block(review),
      ).isStructuredReview,
    ).toBe(false);
    expect(
      extractPrReviewPayload("Progress\n" + block(review)).isStructuredReview,
    ).toBe(false);
    expect(
      extractMentionReply("Progress\n" + block({ reply: "Done." })),
    ).toBeNull();
  });

  test("reject inconsistent approvals and findings that would make bad inline anchors", () => {
    expect(
      extractPrReviewPayload(block({ ...review, verdict: "approve" }))
        .isStructuredReview,
    ).toBe(false);
    expect(
      extractPrReviewPayload(block({ ...review, findings: [] }))
        .isStructuredReview,
    ).toBe(false);
    expect(
      extractPrReviewPayload(
        block({ ...review, findings: [{ ...review.findings[0], line: -1 }] }),
      ).isStructuredReview,
    ).toBe(false);
  });
});

describe("coverage-gated verdict", () => {
  test("approval is never emitted without explicitly complete coverage", () => {
    for (const coverage of [undefined, "partial", "unverified"]) {
      const result = extractPrReviewPayload(
        block({
          verdict: "approve",
          summary: "No blocking issues.",
          findings: [],
          confidence: 5,
          ...(coverage ? { coverage } : {}),
        }),
      );
      expect(result.isStructuredReview).toBe(true);
      expect(result.verdict).toBe("comment");
      expect(result.summary).toContain("coverage");
      expect(result.confidence).toBeLessThanOrEqual(2);
    }
    expect(
      extractPrReviewPayload(
        block({
          verdict: "approve",
          summary: "No blocking issues.",
          findings: [],
          confidence: 5,
          coverage: "complete",
        }),
        true,
      ).verdict,
    ).toBe("approve");
  });
  test("a model's complete declaration alone cannot approve", () => {
    expect(
      extractPrReviewPayload(
        block({
          verdict: "approve",
          summary: "Looks good.",
          findings: [],
          confidence: 5,
          coverage: "complete",
        }),
      ).verdict,
    ).toBe("comment");
  });
  test("invalid explicit coverage is rejected", () => {
    expect(
      extractPrReviewPayload(block({ ...review, coverage: "probably" }))
        .isStructuredReview,
    ).toBe(false);
  });
});
