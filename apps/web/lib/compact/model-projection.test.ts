import { describe, expect, test } from "bun:test";
import type { ModelMessage } from "ai";
import {
  makeContinuationModelProjection,
  restoreContinuationModelProjection,
} from "./model-projection";

const user = {
  id: "user-1",
  role: "user",
  parts: [{ type: "text", text: "Deploy once." }],
};
const assistant = {
  id: "assistant-1",
  role: "assistant",
  parts: [
    {
      type: "tool-bash",
      state: "output-available",
      input: { z: 2, a: 1 },
      output: "done",
    },
  ],
};
const modelMessages: ModelMessage[] = [
  { role: "user", content: "Checkpoint before current task." },
  { role: "user", content: "Deploy once." },
  {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: "deploy",
        toolName: "bash",
        input: { z: 2, a: 1 },
      },
    ],
  },
  {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "deploy",
        toolName: "bash",
        output: { type: "text", value: "done" },
      },
    ],
  },
];

describe("durable continuation model projection", () => {
  function create() {
    return makeContinuationModelProjection({
      contextFingerprint: "a".repeat(64),
      modelMessages,
      history: [user],
      assistant,
    });
  }

  test("restores exact model history after handoff without repeating completed tool calls", () => {
    const projection = create();
    expect(projection).toBeDefined();
    const restored = restoreContinuationModelProjection({
      projection,
      history: [user, assistant],
      assistantId: assistant.id,
    });
    expect(restored).toEqual(modelMessages);
    expect(JSON.stringify(restored)).toBe(JSON.stringify(modelMessages));
  });

  test("ignores synthetic notices and JSONB property reordering when checking persisted history", () => {
    const notice = {
      id: "notice",
      role: "assistant",
      parts: [],
      metadata: { isCompactionNotice: true },
    };
    const reordered = {
      ...assistant,
      parts: [
        {
          output: "done",
          input: { a: 1, z: 2 },
          state: "output-available",
          type: "tool-bash",
        },
      ],
    };
    expect(
      restoreContinuationModelProjection({
        projection: create(),
        history: [user, notice, reordered],
        assistantId: assistant.id,
      }),
    ).toEqual(modelMessages);
  });

  test("falls back on an unprocessed user message, missing message, rewind, or same-ID edit", () => {
    const projection = create();
    for (const history of [
      [
        user,
        assistant,
        {
          id: "user-2",
          role: "user",
          parts: [{ type: "text", text: "Also test." }],
        },
      ],
      [assistant],
      [user],
      [
        { ...user, parts: [{ type: "text", text: "Don't deploy." }] },
        assistant,
      ],
      [user, { ...assistant, parts: [] }],
    ]) {
      expect(
        restoreContinuationModelProjection({
          projection,
          history,
          assistantId: assistant.id,
        }),
      ).toBeUndefined();
    }
  });

  test("does not silently trim an oversized or unicode-heavy projection", () => {
    expect(
      makeContinuationModelProjection({
        contextFingerprint: "a".repeat(64),
        history: [user],
        assistant,
        modelMessages: [{ role: "user", content: "💡".repeat(160_000) }],
      }),
    ).toBeUndefined();
  });

  test("unknown prepared provider identity cannot create a reusable snapshot", () => {
    expect(
      makeContinuationModelProjection({
        modelMessages,
        history: [user],
        assistant,
      }),
    ).toBeUndefined();
  });

  test("requires matching assistant identity", () => {
    expect(
      restoreContinuationModelProjection({
        projection: create(),
        history: [user, assistant],
        assistantId: "different-assistant",
      }),
    ).toBeUndefined();
  });
});
