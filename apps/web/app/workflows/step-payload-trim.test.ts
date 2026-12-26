import { describe, expect, test } from "bun:test";
import type { ModelMessage } from "ai";
import {
  boundStepModelMessagesForSerialization,
  measureUtf8JsonBytes,
  hasMediaPayload,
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
    expect(oldToolJson).toContain("older tool output");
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
    // 120 turns so the bounded first pass still exceeds the 750 KB threshold.
    for (let i = 1; i <= 120; i++) {
      msgs.push(...makeToolTurn(i, 65_000));
    }
    const rawBytes = JSON.stringify(msgs).length;
    expect(rawBytes).toBeGreaterThan(3_000_000);

    const out = boundStepModelMessagesForSerialization(msgs);
    expect(out.wasTrimmed).toBe(true);
    expect(out.serializedBytes).toBeLessThan(750_000);
    expect(DEFAULT_SEGMENT_MAX_STEPS).toBe(25);
    expect(MAX_SEGMENT_SERIALIZED_BYTES).toBe(16 * 1024 * 1024);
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

  test("preserves array shape for content-type tool-result outputs", () => {
    const msgs = [
      {
        role: "tool" as const,
        content: [
          {
            type: "tool-result" as const,
            toolCallId: "tc-content",
            toolName: "read",
            output: {
              type: "content" as const,
              value: [
                { type: "text", text: "H".repeat(40_000) },
                { type: "text", text: "T".repeat(40_000) },
              ],
            },
          },
        ],
      } as unknown as ModelMessage,
      ...makeToolTurn(2, 500),
      ...makeToolTurn(3, 500),
      ...makeToolTurn(4, 500),
    ];
    const out = boundStepModelMessagesForSerialization(msgs, {
      maxToolChars: 5_000,
    });
    const first = out.messages[0] as unknown as {
      content: Array<{ output: { type: string; value: unknown } }>;
    };
    expect(first.content[0]?.output.type).toBe("content");
    expect(Array.isArray(first.content[0]?.output.value)).toBe(true);
    expect(JSON.stringify(first).length).toBeLessThan(20_000);
  });

  test("trims oversized historical user messages and scrubs base64", () => {
    const msgs = [
      {
        role: "user" as const,
        content:
          "LOG\n" +
          "l".repeat(60_000) +
          "\ndata:image/png;base64," +
          "B".repeat(20_000),
      },
      ...makeToolTurn(1, 500),
      ...makeToolTurn(2, 500),
      ...makeToolTurn(3, 500),
      ...makeToolTurn(4, 500),
    ];
    // Historical user messages are only bounded in the strict pass.
    const out = boundStepModelMessagesForSerialization(msgs, {
      strictThresholdBytes: 1,
    });
    const first = JSON.stringify(out.messages[0]);
    expect(first).toContain("trimmed");
    expect(first).not.toContain("B".repeat(500));
  });

  test("trimString stays within maxChars and does not split surrogate pairs", () => {
    const emoji = "🚀".repeat(7000);
    const msgs = [
      { role: "user" as const, content: emoji },
      ...makeToolTurn(1, 500),
      ...makeToolTurn(2, 500),
      ...makeToolTurn(3, 500),
      ...makeToolTurn(4, 500),
    ];
    const out = boundStepModelMessagesForSerialization(msgs, {
      strictThresholdBytes: 1,
    });
    const user = out.messages[0] as { content: string };
    expect(user.content.length).toBeLessThanOrEqual(12_000);
    expect(user.content).toContain("trimmed");
    expect(user.content).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(user.content).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  test("re-trimming is idempotent so the prompt prefix stays stable", () => {
    const msgs: ModelMessage[] = [
      { role: "user", content: "x" },
      ...makeToolTurn(1, 40_000),
      ...makeToolTurn(2, 40_000),
      ...makeToolTurn(3, 40_000),
      ...makeToolTurn(4, 40_000),
    ];
    const first = boundStepModelMessagesForSerialization(msgs);
    // Same size class: the trimmed output stays stable when re-processed.
    const second = boundStepModelMessagesForSerialization(first.messages, {
      strictThresholdBytes: Number.MAX_SAFE_INTEGER,
    });
    const firstNonStrict = boundStepModelMessagesForSerialization(msgs, {
      strictThresholdBytes: Number.MAX_SAFE_INTEGER,
    });
    expect(second.messages).toEqual(firstNonStrict.messages);
    expect(second.serializedBytes).toBe(firstNonStrict.serializedBytes);
    expect(second.messages).toEqual(first.messages);
    expect(second.serializedBytes).toBe(first.serializedBytes);
  });

  test("bounds a multi-part content output under one aggregate budget", () => {
    const parts = Array.from({ length: 40 }, (_, i) => ({
      type: "text",
      text: `PART_${i}_` + "z".repeat(190_000),
    }));
    const msgs = [
      { role: "user" as const, content: "inspect" },
      {
        role: "tool" as const,
        content: [
          {
            type: "tool-result" as const,
            toolCallId: "tc-multi",
            toolName: "read",
            output: { type: "content" as const, value: parts },
          },
        ],
      } as unknown as ModelMessage,
      ...makeToolTurn(1, 500),
      ...makeToolTurn(2, 500),
      ...makeToolTurn(3, 500),
    ];
    const out = boundStepModelMessagesForSerialization(msgs, {
      maxToolChars: 10_000,
    });
    const first = out.messages[1] as unknown as {
      content: Array<{ output: { type: string; value: unknown } }>;
    };
    expect(Array.isArray(first.content[0]?.output.value)).toBe(true);
    expect(JSON.stringify(out.messages[1]).length).toBeLessThan(30_000);
  });

  test("an oversized string containing a trim marker is still trimmed to maxChars", () => {
    const marker = "...[trimmed 5 chars of older tool output]...";
    const msgs = [
      { role: "user" as const, content: "x" },
      {
        role: "tool" as const,
        content: [
          {
            type: "tool-result" as const,
            toolCallId: "tc-marker",
            toolName: "read",
            output: {
              type: "text" as const,
              value: "HEAD\n" + marker + "y".repeat(30_000),
            },
          },
        ],
      } as unknown as ModelMessage,
      ...makeToolTurn(1, 500),
      ...makeToolTurn(2, 500),
      ...makeToolTurn(3, 500),
    ];
    const out = boundStepModelMessagesForSerialization(msgs, {
      maxToolChars: 2_000,
    });
    const serialized = JSON.stringify(out.messages[1]);
    expect(serialized.length).toBeLessThan(3_000);
    expect(serialized).toContain("trimmed");
  });

  test("marker-strip re-trim never returns more than maxChars", () => {
    const marker =
      "...[trimmed 100 chars of older tool output to keep workflow step payload bounded]...";
    const markerBody = "x".repeat(200);
    const msgs = [
      { role: "user" as const, content: "u" },
      {
        role: "tool" as const,
        content: [
          {
            type: "tool-result" as const,
            toolCallId: "tc-m",
            toolName: "read",
            output: {
              type: "text" as const,
              value: `HEAD${marker}${markerBody}TAIL`,
            },
          },
        ],
      } as unknown as ModelMessage,
    ];
    const out = boundStepModelMessagesForSerialization(msgs, {
      recentWindow: 0,
      maxToolChars: 120,
      strictThresholdBytes: Number.MAX_SAFE_INTEGER,
    });
    const result = out.messages[1] as unknown as {
      content: Array<{ output: { value: string } }>;
    };
    const value = result.content[0]?.output.value ?? "";
    expect(value.length).toBeLessThanOrEqual(120);
  });

  test("trimmed reasoning parts drop signature/providerOptions", () => {
    const reasoningText = "thinking ".repeat(1000);
    const msgs = [
      {
        role: "assistant" as const,
        content: [
          {
            type: "reasoning" as const,
            text: reasoningText,
            providerOptions: { anthropic: { signature: "sig-1" } },
            signature: "sig-1",
          },
          ...Array.from({ length: 6 }, (_, i) => ({
            type: "text" as const,
            text: `recent ${i}`,
          })),
        ],
      } as unknown as ModelMessage,
      { role: "user" as const, content: "recent" },
      ...Array.from({ length: 6 }, (_, i) => ({
        role: "user" as const,
        content: `tail ${i}`,
      })),
    ];
    const out = boundStepModelMessagesForSerialization(msgs, {
      maxToolChars: 200,
      strictThresholdBytes: Number.MAX_SAFE_INTEGER,
    });
    const first = out.messages[0] as unknown as {
      content: Array<Record<string, unknown>>;
    };
    const reasoning = first.content[0] as Record<string, unknown>;
    expect(reasoning.type).toBe("text");
    expect(reasoning.signature).toBeUndefined();
    expect(reasoning.providerOptions).toBeUndefined();
  });

  test("depth > 8 preserves container shapes instead of stringifying", () => {
    let nested: unknown = "leaf";
    for (let i = 0; i < 10; i++) {
      nested = { level: i, child: nested };
    }
    const msgs = [
      { role: "user" as const, content: "u" },
      {
        role: "tool" as const,
        content: [
          {
            type: "tool-result" as const,
            toolCallId: "tc-d",
            toolName: "read",
            output: { type: "json" as const, value: nested },
          },
        ],
      } as unknown as ModelMessage,
    ];
    const out = boundStepModelMessagesForSerialization(msgs, {
      maxToolChars: 100_000,
      strictThresholdBytes: Number.MAX_SAFE_INTEGER,
    });
    const first = out.messages[1] as unknown as {
      content: Array<{ output: { value: unknown } }>;
    };
    expect(typeof first.content[0]?.output.value).toBe("object");
  });

  test("strict pass still runs when maxToolChars is below the default strict limit", () => {
    const huge = Array.from({ length: 30 }, (_, i) => ({
      type: "text",
      text: `P${i}:` + "q".repeat(30_000),
    }));
    const msgs = [
      { role: "user" as const, content: "u" },
      {
        role: "tool" as const,
        content: [
          {
            type: "tool-result" as const,
            toolCallId: "tc-strict",
            toolName: "read",
            output: { type: "content" as const, value: huge },
          },
        ],
      } as unknown as ModelMessage,
    ];
    const out = boundStepModelMessagesForSerialization(msgs, {
      maxToolChars: 1_000,
    });
    expect(out.serializedBytes).toBeLessThan(800_000);
  });

  test("normal pass leaves short historical user messages untouched", () => {
    const msgs = [
      { role: "user" as const, content: "A".repeat(9_000) },
      ...makeToolTurn(1, 500),
      ...makeToolTurn(2, 500),
      ...makeToolTurn(3, 500),
      ...makeToolTurn(4, 500),
    ];
    const out = boundStepModelMessagesForSerialization(msgs, {
      strictThresholdBytes: Number.MAX_SAFE_INTEGER,
    });
    expect((out.messages[0] as { content: string }).content).toBe(
      "A".repeat(9_000),
    );
  });
});

describe("media detection for spend estimates", () => {
  test("text and tool JSON are not media", () => {
    expect(
      hasMediaPayload([
        { role: "user", content: "hello" },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "1",
              toolName: "x",
              output: {
                type: "json",
                value: { type: "file", name: "document" },
              },
            },
          ],
        },
      ] as ModelMessage[]),
    ).toBe(false);
  });
  test("native and legacy media parts are excluded from text estimate", () => {
    for (const part of [
      { type: "image", image: "data:image/png;base64,abc" },
      { type: "file", data: "abc", mediaType: "application/pdf" },
      {
        type: "tool-result",
        toolCallId: "1",
        toolName: "read",
        output: {
          type: "content",
          value: [{ type: "file-data", data: "abc", mediaType: "image/png" }],
        },
      },
      { type: "tool-result", content: [{ type: "image-data", data: "abc" }] },
    ]) {
      expect(
        hasMediaPayload([
          { role: "tool", content: [part] },
        ] as unknown as ModelMessage[]),
      ).toBe(true);
    }
  });
});
