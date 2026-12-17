import { describe, expect, test } from "bun:test";
import type { ModelMessage } from "ai";
import {
  boundStepModelMessagesForSerialization,
  measureUtf8JsonBytes,
  DEFAULT_SEGMENT_MAX_STEPS,
  MAX_SEGMENT_SERIALIZED_BYTES,
  RECENT_UNTOUCHED_MESSAGES,
} from "./step-payload-trim";

function makeToolTurn(stepIdx: number, outputSize: number): ModelMessage[] {
  const toolCallId = `tc-${stepIdx}`;
  return [
    {
      role: "assistant",
      content: [
        {
          type: "reasoning",
          text: `Thinking step ${stepIdx}: ` + "r".repeat(5000),
        },
        {
          type: "tool-call",
          toolCallId,
          toolName: "read",
          input: { path: `src/file${stepIdx}.ts` },
        },
      ],
    } as unknown as ModelMessage,
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId,
          toolName: "read",
          output: {
            type: "json",
            value: {
              content:
                `FILE_${stepIdx}_HEAD\n` +
                "x".repeat(outputSize) +
                `\nFILE_${stepIdx}_TAIL`,
            },
          },
        },
      ],
    } as unknown as ModelMessage,
  ];
}

describe("boundStepModelMessagesForSerialization", () => {
  test("leaves short conversations within recentWindow completely untouched", () => {
    const msgs: ModelMessage[] = [
      { role: "user", content: "Fix bug" },
      ...makeToolTurn(1, 50_000),
      ...makeToolTurn(2, 50_000),
    ];
    expect(msgs.length).toBeLessThanOrEqual(RECENT_UNTOUCHED_MESSAGES);
    const out = boundStepModelMessagesForSerialization(msgs);
    expect(out.wasTrimmed).toBe(false);
    expect(out.messages).toBe(msgs);
  });

  test("preserves latest 6 messages verbatim while trimming older large tool outputs & reasoning", () => {
    const msgs: ModelMessage[] = [{ role: "user", content: "Refactor repo" }];
    for (let i = 1; i <= 15; i++) {
      msgs.push(...makeToolTurn(i, 40_000));
    }
    const rawBytes = JSON.stringify(msgs).length;
    const out = boundStepModelMessagesForSerialization(msgs);

    expect(out.wasTrimmed).toBe(true);
    expect(out.messages.length).toBe(msgs.length); // Every message & tool-call/result pair preserved!
    expect(out.serializedBytes).toBeLessThan(rawBytes * 0.5);

    // Recent 6 messages are identical references
    for (
      let i = msgs.length - RECENT_UNTOUCHED_MESSAGES;
      i < msgs.length;
      i++
    ) {
      expect(out.messages[i]).toBe(msgs[i]);
    }
    // Older tool result preserves head & tail markers
    const oldToolJson = JSON.stringify(out.messages[2]);
    expect(oldToolJson).toContain("FILE_1_HEAD");
    expect(oldToolJson).toContain("FILE_1_TAIL");
    expect(oldToolJson).toContain("trimmedForStepPayload");
  });

  test("scrubs inline base64 data URLs from older tool outputs", () => {
    const msgs: ModelMessage[] = [
      { role: "user", content: "Inspect screenshot" },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc-img",
            toolName: "browser",
            output: {
              type: "text",
              value: "data:image/png;base64," + "A".repeat(20_000),
            },
          },
        ],
      } as unknown as ModelMessage,
      ...makeToolTurn(2, 500),
      ...makeToolTurn(3, 500),
      ...makeToolTurn(4, 500),
    ];
    const out = boundStepModelMessagesForSerialization(msgs);
    const scrubbed = JSON.stringify(out.messages[1]);
    expect(scrubbed).toContain("inline base64 omitted");
    expect(scrubbed).not.toContain("A".repeat(500));
  });

  test("triggers strict pass when payload still exceeds 750 KB threshold", () => {
    const msgs: ModelMessage[] = [{ role: "user", content: "Huge session" }];
    for (let i = 1; i <= 50; i++) {
      msgs.push(...makeToolTurn(i, 65_000)); // >3.3 MB raw, matching prod incident
    }
    const rawBytes = JSON.stringify(msgs).length;
    expect(rawBytes).toBeGreaterThan(3_000_000);

    const out = boundStepModelMessagesForSerialization(msgs);
    expect(out.wasTrimmed).toBe(true);
    expect(out.serializedBytes).toBeLessThan(550_000);
    expect(DEFAULT_SEGMENT_MAX_STEPS).toBe(25);
    expect(MAX_SEGMENT_SERIALIZED_BYTES).toBe(4 * 1024 * 1024);
  });
  test("measures real UTF-8 byte length for multibyte CJK/emoji payloads", () => {
    const emojiPayload = "🚀".repeat(1000); // 2000 UTF-16 code units, 4000 UTF-8 bytes
    expect(measureUtf8JsonBytes(emojiPayload)).toBe(4002);
  });

  test("caps pathological >200KB tool results even within the recent window", () => {
    const huge = "x".repeat(300_000);
    const msgs = [
      { role: "user" as const, content: "inspect log" },
      {
        role: "tool" as const,
        content: [
          {
            type: "tool-result" as const,
            toolCallId: "tc-mega",
            toolName: "bash",
            output: { type: "text" as const, value: huge },
          },
        ],
      },
    ];
    const res = boundStepModelMessagesForSerialization(msgs);
    expect(res.wasTrimmed).toBe(true);
    expect(res.serializedBytes).toBeLessThan(220_000);
  });
});
