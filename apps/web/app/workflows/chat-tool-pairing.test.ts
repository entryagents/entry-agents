import { expect, test } from "bun:test";
import type { ModelMessage } from "ai";
import { stripDanglingToolCalls } from "./chat-compaction";

test("workflow removes only invalid parallel tool calls when a matching ID appears in a later assistant block", () => {
  const messages: ModelMessage[] = [
    { role: "user", content: "Check files" },
    {
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "old", toolName: "read", input: {} },
        {
          type: "tool-call",
          toolCallId: "paired",
          toolName: "read",
          input: {},
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "paired",
          toolName: "read",
          output: { type: "text", value: "real result" },
        },
      ],
    },
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "old",
          toolName: "read",
          input: { path: "different file" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "old",
          toolName: "read",
          output: { type: "text", value: "different result" },
        },
      ],
    },
  ];
  stripDanglingToolCalls(messages);
  expect(messages).toHaveLength(5);
  expect(messages[1]).toMatchObject({
    content: [{ type: "tool-call", toolCallId: "paired" }],
  });
  expect(messages[3]).toMatchObject({
    content: [{ type: "tool-call", toolCallId: "old" }],
  });
});
