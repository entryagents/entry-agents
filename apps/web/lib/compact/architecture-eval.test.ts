import { describe, expect, test } from "bun:test";
import type { ModelMessage } from "ai";
import {
  makeContinuationModelProjection,
  restoreContinuationModelProjection,
} from "./model-projection";
import {
  restoreCheckpointHistory,
  boundToolResultHistory,
  estimatedHistoryTokens,
} from "./continuation";

const n = 100;
type Ui = {
  id: string;
  role: string;
  parts: unknown;
  metadata?: { isCompactionNotice?: boolean };
};
function fixture(i: number) {
  const num = 8 + ((i * 7) % 20);
  const history: Ui[] = Array.from({ length: num }, (_, j) => ({
    id: `m-${i}-${j}`,
    role: j % 2 ? "assistant" : "user",
    parts: [{ type: "text", text: `previous-${j}-${i}` }],
  }));
  const newest: Ui = {
    id: `request-${i}`,
    role: "user",
    parts: [{ type: "text", text: `Deploy once then continue ${i}` }],
  };
  history.push(newest);
  const assistant: Ui = {
    id: `assistant-${i}`,
    role: "assistant",
    parts: [
      {
        type: "tool-bash",
        input: { b: i, a: i + 1 },
        state: "output-available",
        output: `completed-${i}`,
      },
    ],
  };
  const messages: ModelMessage[] = [
    { role: "user", content: `Previous checkpoint ${i}` },
    { role: "user", content: `Deploy once then continue ${i}` },
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: `call-${i}`,
          toolName: "bash",
          input: { b: i, a: i + 1 },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: `call-${i}`,
          toolName: "bash",
          output: { type: "text", value: `completed-${i}` },
        },
      ],
    },
  ];
  const projection = makeContinuationModelProjection({
    contextFingerprint: "a".repeat(64),
    modelMessages: messages,
    history,
    assistant,
  });
  if (!projection) throw new Error("unexpected missing projection");
  return { history, assistant, messages, projection, newest };
}
function restore(f: ReturnType<typeof fixture>, history: Ui[]) {
  return restoreContinuationModelProjection({
    projection: f.projection,
    history,
    assistantId: f.assistant.id,
  });
}
describe("1000 deterministic offline context continuity scenarios (10 cohorts x 100)", () => {
  test("01 valid continuation preserves exact model payload and completed tool pair", () => {
    for (let i = 0; i < n; i++) {
      const f = fixture(i);
      expect(JSON.stringify(restore(f, [...f.history, f.assistant]))).toBe(
        JSON.stringify(f.messages),
      );
    }
  });
  test("02 JSONB key reorder + synthetic compaction notice: preserve cacheable projected prefix", () => {
    for (let i = 0; i < n; i++) {
      const f = fixture(i);
      const notice: Ui = {
        id: "notice",
        role: "assistant",
        parts: [],
        metadata: { isCompactionNotice: true },
      };
      const reordered: Ui = {
        ...f.assistant,
        parts: [
          {
            output: `completed-${i}`,
            state: "output-available",
            input: { a: i + 1, b: i },
            type: "tool-bash",
          },
        ],
      };
      expect(
        JSON.stringify(restore(f, [...f.history, notice, reordered])),
      ).toBe(JSON.stringify(f.messages));
    }
  });
  test("03 new user/pending steering appended after projection rejects stale payload", () => {
    for (let i = 0; i < n; i++) {
      const f = fixture(i);
      expect(
        restore(f, [
          ...f.history,
          f.assistant,
          {
            id: "new",
            role: "user",
            parts: [{ type: "text", text: "New instruction" }],
          },
        ]),
      ).toBeUndefined();
    }
  });
  test("04 same-ID historical edit rejects", () => {
    for (let i = 0; i < n; i++) {
      const f = fixture(i);
      const altered = f.history.map((m, j) =>
        j === i % f.history.length
          ? { ...m, parts: [{ type: "text", text: "changed" }] }
          : m,
      );
      expect(restore(f, [...altered, f.assistant])).toBeUndefined();
    }
  });
  test("05 rewind or missing cutoff: no stale summary restored", () => {
    for (let i = 0; i < n; i++) {
      const f = fixture(i);
      const raw = f.history.slice(1);
      expect(restore(f, [...raw, f.assistant])).toBeUndefined();
      const x = restoreCheckpointHistory(raw, {
        summaryText: "stale",
        compactedUpToMessageId: f.history[0]!.id,
        compactedUpToMessageCount: 1,
      });
      expect(x.summary).toBeUndefined();
      expect(x.messages).toEqual(raw);
    }
  });
  test("06 active assistant state changed or missing: reject", () => {
    for (let i = 0; i < n; i++) {
      const f = fixture(i);
      expect(
        restore(f, [...f.history, { ...f.assistant, parts: [] }]),
      ).toBeUndefined();
      expect(restore(f, f.history)).toBeUndefined();
    }
  });
  test("07 oversize projection Unicode payload rejected without silent truncation", () => {
    for (let i = 0; i < n; i++) {
      const f = fixture(i);
      const oversized: ModelMessage[] = [
        { role: "user", content: "🖥".repeat(132_000 + i * 23) },
      ];
      expect(
        makeContinuationModelProjection({
          contextFingerprint: "a".repeat(64),
          modelMessages: oversized,
          history: f.history,
          assistant: f.assistant,
        }),
      ).toBeUndefined();
    }
  });
  test("08 legacy zero/null checkpoint preserves all raw history and advisory summary", () => {
    for (let i = 0; i < n; i++) {
      const f = fixture(i);
      const restored = restoreCheckpointHistory(f.history, {
        summaryText: "old checkpoint",
        compactedUpToMessageCount: 0,
      });
      expect(restored.messages).toEqual(f.history);
      expect(restored.summaryIsAdvisory).toBe(true);
      expect(restored.needsRecheck).toBe(true);
    }
  });
  test("09 anchored immediate follow-up keeps every new user message and correct order", () => {
    for (let i = 0; i < n; i++) {
      const f = fixture(i);
      const extra: Ui = {
        id: "u-next",
        role: "user",
        parts: [{ type: "text", text: "Continue" }],
      };
      const subsequent: Ui[] = [
        extra,
        {
          id: "u-next-2",
          role: "user",
          parts: [{ type: "text", text: "Also run tests" }],
        },
      ];
      const restored = restoreCheckpointHistory([...f.history, ...subsequent], {
        summaryText: "previous",
        compactedUpToMessageCount: f.history.length,
        compactedUpToMessageId: f.newest.id,
      });
      expect(restored.messages.slice(-2)).toEqual(subsequent);
      expect(restored.summary).toBe("previous");
    }
  });
  test("10 oversized tool results bounded without dropping latest prompt, tool ID or result verdict", () => {
    for (let i = 0; i < n; i++) {
      const f = fixture(i);
      const msgs = [
        ...f.messages.slice(0, -1),
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolName: "bash",
              toolCallId: `call-${i}`,
              output: {
                type: "text",
                value: "x".repeat(90_000 + i * 75) + `verdict-${i}`,
              },
            },
          ],
        },
      ] as ModelMessage[];
      const bounded = boundToolResultHistory(msgs, 16_000);
      expect(bounded.slice(0, 3)).toEqual(msgs.slice(0, 3));
      expect(JSON.stringify(bounded.at(-1))).toContain(`call-${i}`);
      expect(JSON.stringify(bounded.at(-1))).toContain(`verdict-${i}`);
      expect(estimatedHistoryTokens(bounded)).toBeLessThan(16_000);
      expect(estimatedHistoryTokens(msgs)).toBeGreaterThan(16_000);
    }
  });
});
