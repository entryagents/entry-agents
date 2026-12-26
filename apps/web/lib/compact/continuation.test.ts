import { describe, expect, test } from "bun:test";
import type { ModelMessage } from "ai";
import {
  boundToolResultHistory,
  effectiveCompactionHistory,
  isSmallerContextProjection,
  latestUserRequestsBeforeTail,
  restoreCheckpointHistory,
  selectContinuationAssistant,
  shouldMeasureHistory,
} from "./continuation";

const history = Array.from({ length: 24 }, (_, i) => ({
  id: `message-${i}`,
  role: i % 2 === 0 ? "user" : "assistant",
  content: `original message ${i}`,
}));

describe("compaction continuation", () => {
  test("summary growth is not counted as compaction", () => {
    const original: ModelMessage[] = [
      { role: "user", content: "short request" },
    ];
    expect(
      isSmallerContextProjection(original, [
        { role: "user", content: "long summary".repeat(100) },
      ]),
    ).toBe(false);
    expect(isSmallerContextProjection(original, original)).toBe(false);
    expect(
      isSmallerContextProjection(
        [{ role: "user", content: "x".repeat(1000) }],
        original,
      ),
    ).toBe(true);
  });

  test("zero/null legacy checkpoint preserves all raw history and summary", () => {
    const newest = { id: "continue", role: "user", content: "continue" };
    const messages = [...history, newest];
    const restored = restoreCheckpointHistory(messages, {
      compactedUpToMessageCount: 0,
      summaryText: "Completed migration; do not repeat the write.",
    });
    expect(restored.messages).toEqual(messages);
    expect(restored.summary).toContain("do not repeat");
    expect(restored.summaryIsAdvisory).toBe(true);
    expect(restored.needsRecheck).toBe(true);
  });

  test("anchored approximate checkpoint is used on immediate follow-up", () => {
    const first = { id: "new-1", role: "user", content: "resume" };
    const second = { id: "new-2", role: "user", content: "also test" };
    const restored = restoreCheckpointHistory([...history, first, second], {
      compactedUpToMessageCount: 24,
      compactedUpToMessageId: "message-23",
      summaryText: "Prior work",
    });
    expect(restored.summary).toBe("Prior work");
    expect(restored.messages.length).toBeLessThan(history.length);
    expect(restored.messages.slice(-2)).toEqual([first, second]);
  });

  test("missing anchor after rewind never restores a stale summary", () => {
    const restored = restoreCheckpointHistory(history, {
      compactedUpToMessageCount: 24,
      compactedUpToMessageId: "deleted",
      summaryText: "Deleted work",
    });
    expect(restored.messages).toEqual(history);
    expect(restored.summary).toBeUndefined();
    expect(restored.needsRecheck).toBe(true);
  });

  test("manual exact checkpoint preserves every unprocessed message", () => {
    const restored = restoreCheckpointHistory(history, {
      compactedUpToMessageCount: 4,
      compactedUpToMessageId: "message-3",
      summaryText: "Done",
      exactBoundary: true,
    });
    expect(restored.messages).toEqual(history.slice(4));
  });

  test("synthetic notice cannot become active assistant or cutoff", () => {
    const notice = {
      id: "compact_notice",
      role: "assistant",
      content: "compacted",
      metadata: { isCompactionNotice: true },
    };
    const effective = effectiveCompactionHistory([...history, notice]);
    expect(effective).toEqual(history);
    expect(selectContinuationAssistant(effective)?.id).toBe("message-23");
    expect(selectContinuationAssistant(effective, "message-21")?.id).toBe(
      "message-21",
    );
  });

  test("automatic compaction keeps consecutive active prompts before a tool tail", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "old goal" },
      { role: "assistant", content: "done" },
      { role: "user", content: "new task" },
      { role: "user", content: "also run tests" },
      { role: "assistant", content: "working" },
      { role: "assistant", content: "more progress" },
    ];
    expect(latestUserRequestsBeforeTail(messages, 5)).toEqual(
      messages.slice(2, 4),
    );
    expect(latestUserRequestsBeforeTail(messages, 2)).toEqual([]);
  });

  test("large few-row history is measured and tool result shrinks without replay", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "Write only once; resume." },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "write-once",
            toolName: "bash",
            input: { cmd: "deploy" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "write-once",
            toolName: "bash",
            output: { type: "text", value: "x".repeat(500_000) + "finished" },
          },
        ],
      },
      { role: "user", content: "continue" },
    ];
    expect(shouldMeasureHistory(messages, 100_000)).toBe(true);
    const bounded = boundToolResultHistory(messages, 100_000);
    expect(bounded[0]).toEqual(messages[0]);
    expect(bounded[1]).toEqual(messages[1]);
    expect(bounded[3]).toEqual(messages[3]);
    expect(JSON.stringify(bounded[2])).toContain("write-once");
    expect(JSON.stringify(bounded[2])).toContain("finished");
    expect(JSON.stringify(bounded[2])).toContain("command already executed");
    expect(JSON.stringify(bounded).length).toBeLessThan(10_000);
    expect(JSON.stringify(messages).length).toBeGreaterThan(500_000);
  });
});
