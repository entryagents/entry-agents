import { describe, expect, it } from "bun:test";
import {
  aggregateCheckRunsState,
  buildChatLinkForRepo,
  dedupeConnectedRepos,
  extractCommitHeadline,
  formatRelativeTimeShort,
  normalizePullRequestState,
  sanitizeHexColor,
} from "./repo-overview";

describe("normalizePullRequestState", () => {
  it("prioritizes merged over closed when merged_at is set", () => {
    expect(
      normalizePullRequestState({
        state: "closed",
        merged_at: "2026-12-09T12:00:00Z",
      }),
    ).toBe("merged");
  });

  it("classifies closed unmerged PRs as closed", () => {
    expect(
      normalizePullRequestState({
        state: "closed",
        merged: false,
        merged_at: null,
      }),
    ).toBe("closed");
  });

  it("classifies open draft PRs as draft", () => {
    expect(
      normalizePullRequestState({
        state: "open",
        draft: true,
      }),
    ).toBe("draft");
  });

  it("classifies open non-draft PRs as open", () => {
    expect(
      normalizePullRequestState({
        state: "open",
        draft: false,
      }),
    ).toBe("open");
  });
});

describe("aggregateCheckRunsState", () => {
  it("returns null for empty runs", () => {
    expect(aggregateCheckRunsState([])).toBeNull();
  });

  it("returns failure if any completed check failed even when others are pending", () => {
    expect(
      aggregateCheckRunsState([
        { status: "in_progress", conclusion: null },
        { status: "completed", conclusion: "failure" },
        { status: "completed", conclusion: "success" },
      ]),
    ).toBe("failure");
  });

  it("returns pending when checks are still queued or in progress", () => {
    expect(
      aggregateCheckRunsState([
        { status: "completed", conclusion: "success" },
        { status: "queued", conclusion: null },
      ]),
    ).toBe("pending");
  });

  it("returns success when all checks completed with success or skipped", () => {
    expect(
      aggregateCheckRunsState([
        { status: "completed", conclusion: "success" },
        { status: "completed", conclusion: "skipped" },
      ]),
    ).toBe("success");
  });
});

describe("dedupeConnectedRepos", () => {
  it("merges duplicate owner/repo entries case-insensitively and sorts by activity", () => {
    const result = dedupeConnectedRepos([
      {
        owner: "entryagents",
        repo: "entry-agents",
        defaultBranch: "main",
        activeChatCount: 2,
        lastActivityAt: "2026-12-09T10:00:00Z",
      },
      {
        owner: "EntryAgents",
        repo: "entry-agents",
        activeChatCount: 3,
        lastActivityAt: "2026-12-09T15:00:00Z",
      },
      {
        owner: "acme",
        repo: "api",
        activeChatCount: 1,
        lastActivityAt: "2026-12-08T10:00:00Z",
      },
    ]);

    expect(result).toHaveLength(2);
    expect(result[0]?.fullName).toBe("entryagents/entry-agents");
    expect(result[0]?.activeChatCount).toBe(5);
    expect(result[0]?.defaultBranch).toBe("main");
    expect(result[1]?.fullName).toBe("acme/api");
  });
});

describe("formatting helpers", () => {
  it("extracts commit headline cleanly", () => {
    expect(extractCommitHeadline("feat: add hub\n\nDetailed body")).toBe(
      "feat: add hub",
    );
    expect(extractCommitHeadline("   ")).toBe("(no commit message)");
  });

  it("formats compact relative timestamps", () => {
    const now = Date.parse("2026-12-10T12:00:00Z");
    expect(formatRelativeTimeShort("2026-12-10T11:59:40Z", now)).toBe(
      "just now",
    );
    expect(formatRelativeTimeShort("2026-12-10T11:45:00Z", now)).toBe(
      "15m ago",
    );
    expect(formatRelativeTimeShort("2026-12-10T09:00:00Z", now)).toBe("3h ago");
    expect(formatRelativeTimeShort("2026-12-05T12:00:00Z", now)).toBe("5d ago");
    expect(formatRelativeTimeShort("2026-06-14T12:00:00Z", now)).toBe("Jun 14");
    expect(formatRelativeTimeShort(null, now)).toBe("—");
  });

  it("builds repo chat links with optional branch", () => {
    expect(
      buildChatLinkForRepo({
        owner: "entryagents",
        repo: "entry-agents",
        branch: "feat/hub",
      }),
    ).toBe(
      "/chats?repoOwner=entryagents&repoName=entry-agents&branch=feat%2Fhub",
    );
  });

  it("sanitizes GitHub label hex colors safely", () => {
    expect(sanitizeHexColor("0e8a16")).toBe("#0e8a16");
    expect(sanitizeHexColor("#d93f0b")).toBe("#d93f0b");
    expect(sanitizeHexColor("not-a-color")).toBe("#71717a");
  });
});
