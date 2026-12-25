import { expect, test } from "bun:test";
import type { UIMessage } from "ai";
import { buildAssistantTurnFlow } from "@/components/chat/sable-turn-grouping";
import type { WebAgentUIMessage } from "@/app/types";
import {
  resolveVersionReviewFiles,
  githubCommitFileToDiff,
  getRecordedCommit,
  storedMessageParts,
} from "./version-review";
import { extractTurnVersions } from "./turn-versions";
test("Review selected from completed file summary still lists the file after GitHub auto-commit clears live diff", () => {
  const messages = [
    {
      id: "a1",
      role: "assistant",
      parts: [
        {
          type: "tool-edit",
          state: "output-available",
          input: {
            filePath: "src/index.ts",
            oldString: "old",
            newString: "new",
          },
          output: { success: true, startLine: 3 },
        },
        {
          type: "data-commit",
          data: {
            status: "success",
            committed: true,
            pushed: true,
            commitSha: "a".repeat(40),
          },
        },
      ],
    },
  ] as unknown as UIMessage[];
  const summary = buildAssistantTurnFlow(
    messages[0] as WebAgentUIMessage,
    false,
  );
  expect(summary.changes.files).toBe(1);
  expect(summary.changedFileDetails.map((file) => file.path)).toEqual([
    "src/index.ts",
  ]);
  const selected = extractTurnVersions(messages)[0]!;
  expect(selected.fileList).toEqual(["src/index.ts"]);
  const review = resolveVersionReviewFiles(selected, messages[0]);
  expect(review.map((row) => row.path)).toEqual(["src/index.ts"]);
});

test("recorded evidence is shown despite clean live branch and exact commit diff wins when available", () => {
  const messages = [
    {
      id: "a",
      role: "assistant",
      parts: [
        {
          type: "tool-edit",
          state: "output-available",
          input: {
            filePath: "/home/boxd/workspace/a.ts",
            oldString: "old",
            newString: "new",
          },
          output: { success: true, startLine: 3 },
        },
        {
          type: "tool-write",
          state: "output-available",
          input: { filePath: "b.ts", content: "saved" },
          output: { success: true },
        },
        {
          type: "tool-edit",
          state: "output-error",
          input: { filePath: "bad.ts" },
        },
      ],
    },
  ] as unknown as UIMessage[];
  const selected = extractTurnVersions(messages, "/home/boxd/workspace")[0]!;
  const commit = githubCommitFileToDiff({
    filename: "a.ts",
    status: "modified",
    additions: 1,
    deletions: 1,
    patch: "@@ -3 +3 @@\n-old\n+new",
  });
  const rows = resolveVersionReviewFiles(
    selected,
    messages[0],
    [
      commit,
      githubCommitFileToDiff({
        filename: "unrelated.ts",
        status: "added",
        additions: 9,
        deletions: 0,
      }),
    ],
    "/home/boxd/workspace",
  );
  expect(rows.map((r) => r.path)).toEqual(["a.ts", "b.ts"]);
  expect(rows[0]?.historySource).toBe("commit");
  expect(rows[0]?.diff).toContain("@@ -3 +3 @@");
  expect(rows[1]?.historySource).toBe("recorded");
  expect(rows[1]?.diff).toBe("");
  expect(rows[1]?.recordedOperations?.[0]?.newText).toBe("saved");
  const fallback = resolveVersionReviewFiles(
    selected,
    messages[0],
    [],
    "/home/boxd/workspace",
  );
  expect(fallback[0]?.recordedOperations?.[0]).toMatchObject({
    kind: "edit",
    oldText: "old",
    newText: "new",
    startLine: 3,
  });
  expect(fallback[0]?.diff).toBe("");
});
test("only successful immutable SHA from stored assistant commit metadata is used", () => {
  const sha = "a".repeat(40);
  const valid = {
    type: "data-commit",
    data: {
      status: "success",
      committed: true,
      commitSha: sha,
      url: "https://github.com/u/r/commit/" + sha,
    },
  };
  expect(
    getRecordedCommit(storedMessageParts({ id: "a", parts: [valid] }))?.sha,
  ).toBe(sha);
  expect(
    getRecordedCommit([{ ...valid, data: { ...valid.data, status: "error" } }]),
  ).toBeNull();
  expect(
    getRecordedCommit([
      { ...valid, data: { ...valid.data, commitSha: "main" } },
    ]),
  ).toBeNull();
});
