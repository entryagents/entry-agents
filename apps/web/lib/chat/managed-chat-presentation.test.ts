import { describe, expect, test } from "bun:test";
import type { WebAgentUIMessage } from "@/app/types";
import type { ReviewSubmission } from "@entry-agents/agent/review-submission";
import {
  buildAutomationTaskEnvelope,
  buildReviewTaskEnvelope,
} from "@/lib/automations/task-envelope";
import {
  buildManagedChatPresentation,
  projectManagedChatMessages,
} from "./managed-chat-presentation";

const sha = "a".repeat(40);
const run = {
  kind: "pr_review" as const,
  repoOwner: "owner",
  repoName: "repo",
  prNumber: 1,
  headSha: sha,
  triggerType: "pr_opened",
};
const user = (text: string, id = "u"): WebAgentUIMessage => ({
  id,
  role: "user",
  parts: [{ type: "text", text }],
});
const response = (text: string, id = "a"): WebAgentUIMessage => ({
  id,
  role: "assistant",
  parts: [{ type: "step-start" }, { type: "text", text }],
});
const task = user(
  buildReviewTaskEnvelope({
    customTask: false,
    repoOwner: "owner",
    repoName: "repo",
    prNumber: 1,
    headSha: sha,
    sandboxChecks: false,
    requestedFocus: "Check authorization",
  }),
);
const result =
  "```json\n" +
  JSON.stringify({
    verdict: "request_changes",
    confidence: 3,
    summary: "The change has one regression.",
    findings: [
      {
        severity: "high",
        title: "Missing access gate",
        description: "Requests bypass a check.",
        file: "app.ts",
        line: 12,
        suggestion: "Verify permission before proceeding.",
      },
    ],
  }) +
  "\n```";
const text = (message: WebAgentUIMessage) =>
  message.parts
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("\n");

describe("managed root message presentation", () => {
  test("original task and review reply look like normal chat without editing underlying source", () => {
    const source = [task, response(result)];
    const original = structuredClone(source);
    const descriptor = buildManagedChatPresentation(run, source);
    const shown = projectManagedChatMessages(source, descriptor, false);
    expect(text(shown[0])).toContain("Review pull request owner/repo #1");
    expect(text(shown[0])).toContain("Focus: Check authorization");
    expect(text(shown[1])).toContain("Awaiting GitHub publication");
    expect(text(shown[1])).toContain("app.ts:12");
    expect(text(shown[1])).not.toContain("```json");
    expect(source).toEqual(original);
  });
  test("typed receipt projects only validated review fields, not raw tool arguments", () => {
    const payload: ReviewSubmission = {
      verdict: "comment",
      confidence: 2,
      coverage: "partial",
      summary: "Coverage was incomplete.",
      findings: [],
    };
    const source: WebAgentUIMessage[] = [
      task,
      {
        id: "a",
        role: "assistant",
        metadata: { lastStepFinishReason: "tool-calls" },
        parts: [
          { type: "step-start" },
          {
            type: "tool-submit_pr_review",
            toolCallId: "submit",
            state: "output-available",
            input: payload,
            output: {
              ok: true,
              kind: "entry-pr-review-submission-v1",
              payload,
            },
          },
        ],
      },
    ];
    const original = structuredClone(source);
    const descriptor = buildManagedChatPresentation(run, source);
    const shown = projectManagedChatMessages(source, descriptor, false);
    expect(text(shown[1]!)).toContain(payload.summary);
    expect(text(shown[1]!)).toContain("Awaiting GitHub publication");
    expect(JSON.stringify(shown[1])).not.toContain(
      "entry-pr-review-submission-v1",
    );
    expect(source).toEqual(original);
    const streaming = projectManagedChatMessages(source, descriptor, true);
    expect(text(streaming[1]!)).toContain("Submitting review for validation");
    expect(JSON.stringify(streaming[1])).not.toContain(
      "entry-pr-review-submission-v1",
    );
    const failed = [
      source[0]!,
      {
        ...source[1]!,
        metadata: { turnError: "invalid submission" },
      },
    ];
    const failedShown = projectManagedChatMessages(failed, descriptor, false);
    expect(text(failedShown[1]!)).toContain(
      "Review submission was not published",
    );
    expect(JSON.stringify(failedShown[1])).not.toContain(
      "entry-pr-review-submission-v1",
    );
  });
  test("ordinary JSON and unmatched or edited task cannot activate managed presentation", () => {
    const source = [task, response(result)];
    expect(projectManagedChatMessages(source, undefined, false)).toBe(source);
    expect(
      buildManagedChatPresentation({ ...run, headSha: "b".repeat(40) }, source),
    ).toBeUndefined();
    expect(
      buildManagedChatPresentation({ ...run, prNumber: 2 }, source),
    ).toBeUndefined();
    const descriptor = buildManagedChatPresentation(run, source);
    const updated = [user("edited task"), response(result)];
    expect(projectManagedChatMessages(updated, descriptor, false)).toBe(
      updated,
    );
  });
  test("preserves intermediate prose and ordinary followups; only final fenced block displayed differently", () => {
    const original =
      'Example before:\n```json\n{"unrelated":true}\n```\n\n' + result;
    const source = [
      task,
      response(original),
      user("Next question", "u2"),
      response(result, "a2"),
    ];
    const shown = projectManagedChatMessages(
      source,
      buildManagedChatPresentation(run, source),
      false,
    );
    expect(text(shown[1])).toContain('```json\n{"unrelated":true}');
    expect(text(shown[1])).toContain("Missing access gate");
    expect(shown[3]).toBe(source[3]);
  });
  test("does not transform live, malformed, tool-terminal or capped review output", () => {
    for (const reply of [
      response("```json\n{}\n```"),
      { ...response(result), metadata: { turnSpendCapped: true } },
      {
        ...response(result),
        metadata: { lastStepFinishReason: "length" as const },
      },
      {
        ...response(result),
        parts: [
          ...response(result).parts,
          {
            type: "tool-read",
            toolCallId: "1",
            state: "output-available",
            input: {},
            output: {},
          },
        ] as WebAgentUIMessage["parts"],
      },
    ]) {
      const source = [task, reply];
      expect(
        projectManagedChatMessages(
          source,
          buildManagedChatPresentation(run, source),
          false,
        )[1],
      ).toBe(reply);
    }
    const source = [task, response(result)];
    expect(
      projectManagedChatMessages(
        source,
        buildManagedChatPresentation(run, source),
        true,
      )[1],
    ).toBe(source[1]);
  });
  test("automation uses saved instructions and normal response, not metadata envelope", () => {
    const autoTask = user(
      buildAutomationTaskEnvelope({
        name: "Daily check",
        prompt: "Verify CI and report the first error.",
        executionMode: "sandbox_free",
        triggerType: "scheduled",
        timezone: "Africa/Lagos",
      }),
    );
    const source = [autoTask, response("Done")];
    const descriptor = buildManagedChatPresentation(
      {
        kind: "automation",
        executionMode: "sandbox_free",
        triggerType: "scheduled",
      },
      source,
    );
    const shown = projectManagedChatMessages(source, descriptor, false);
    expect(text(shown[0])).toBe("Verify CI and report the first error.");
    expect(shown[1]).toBe(source[1]);
    expect(
      buildManagedChatPresentation(
        {
          kind: "automation",
          executionMode: "sandbox",
          triggerType: "scheduled",
        },
        source,
      ),
    ).toBeUndefined();
  });
  test("mention reply is separate validated contract and cannot be shown as a review verdict", () => {
    const mention = user(
      buildReviewTaskEnvelope({
        customTask: true,
        repoOwner: "owner",
        repoName: "repo",
        prNumber: 1,
        headSha: sha,
        sandboxChecks: false,
        requestedFocus: "Explain this method",
      }),
    );
    const source = [
      mention,
      response('```json\n{"reply":"It validates permissions."}\n```'),
    ];
    const descriptor = buildManagedChatPresentation(
      { ...run, triggerType: "pr_mention" },
      source,
    );
    expect(text(projectManagedChatMessages(source, descriptor, false)[1])).toBe(
      "**Awaiting GitHub publication**\n\nIt validates permissions.",
    );
    expect(buildManagedChatPresentation(run, source)).toBeUndefined();
  });
});

test("a confirmed server-owned approval displays as posted, never recomputed without receipts", () => {
  const output =
    " ```json\n" +
    JSON.stringify({
      verdict: "approve",
      confidence: 5,
      coverage: "complete",
      summary: "Review model checked the change.",
      findings: [],
    }) +
    "\n```";
  const source = [task, response(output.trim())];
  const descriptor = buildManagedChatPresentation(
    {
      ...run,
      publication: {
        runId: "run",
        status: "completed",
        verdict: "approve",
        summary: "Verified and posted.",
        findings: [],
        githubReviewId: "987",
      },
    },
    source,
  );
  const shown = text(projectManagedChatMessages(source, descriptor, false)[1]);
  expect(shown).toContain("Approved on GitHub");
  expect(shown).toContain("Verified and posted.");
  expect(shown).not.toContain("Approval withheld");
});

test("pending model approval, final downgrade, and failed publication display distinct factual states", () => {
  const output =
    "```json\n" +
    JSON.stringify({
      verdict: "approve",
      confidence: 5,
      coverage: "complete",
      summary: "Review draft",
      findings: [],
    }) +
    "\n```";
  const source = [task, response(output)];
  for (const state of [
    {
      status: "running",
      verdict: null,
      githubReviewId: null,
      summary: null,
      label: "Awaiting GitHub publication",
    },
    {
      status: "failed",
      verdict: "approve",
      githubReviewId: null,
      summary: "Posting failed.",
      label: "Not published to GitHub",
    },
    {
      status: "completed",
      verdict: "comment",
      githubReviewId: "987",
      summary: "Base changed; approval withheld.",
      label: "Comment posted to GitHub",
    },
  ] as const) {
    const descriptor = buildManagedChatPresentation(
      {
        ...run,
        publication: { ...state, runId: "run", findings: [] },
      },
      source,
    );
    const shown = text(
      projectManagedChatMessages(source, descriptor, false)[1],
    );
    expect(shown).toContain(state.label);
    expect(shown).not.toContain("Approved on GitHub");
    if (state.summary) expect(shown).toContain(state.summary);
  }
});
