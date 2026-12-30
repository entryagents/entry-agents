import { describe, expect, test } from "bun:test";
import type { WebAgentUIMessage } from "@/app/types";
import { mergePreservingLocalWork } from "./merge-preserving-local-work";
import {
  createSyntheticTerminalTextReceipt,
  syntheticTerminalTextPart,
  resolveSyntheticTerminalTextIndex,
} from "./synthetic-terminal-text";

describe("mergePreservingLocalWork", () => {
  test("returns empty array when both inputs are empty", () => {
    expect(mergePreservingLocalWork([], [])).toEqual([]);
    expect(mergePreservingLocalWork(null, null)).toEqual([]);
  });

  test("preserves local messages when server messages are empty", () => {
    const localUserMsg: WebAgentUIMessage = {
      id: "u1",
      role: "user",
      parts: [{ type: "text", text: "Hello AI" }],
    };
    expect(mergePreservingLocalWork([], [localUserMsg])).toEqual([
      localUserMsg,
    ]);
  });

  test("never drops recent local user prompt when server returns stale snapshot", () => {
    const serverMsgs: WebAgentUIMessage[] = [
      {
        id: "u0",
        role: "user",
        parts: [{ type: "text", text: "First prompt" }],
      },
      {
        id: "a0",
        role: "assistant",
        parts: [{ type: "text", text: "First response" }],
      },
    ];

    const localMsgs: WebAgentUIMessage[] = [
      ...serverMsgs,
      {
        id: "u1-failed-to-reach-server",
        role: "user",
        parts: [{ type: "text", text: "Second prompt that hit error" }],
      },
    ];

    const merged = mergePreservingLocalWork(serverMsgs, localMsgs);
    expect(merged.length).toBe(3);
    expect(merged[2]?.id).toBe("u1-failed-to-reach-server");
    expect(merged[2]?.parts[0]).toEqual({
      type: "text",
      text: "Second prompt that hit error",
    });
  });

  test("merges in-flight streaming parts without losing local work", () => {
    const serverMsgs: WebAgentUIMessage[] = [
      {
        id: "a1",
        role: "assistant",
        parts: [{ type: "text", text: "Hello" }],
      },
    ];

    const localMsgs: WebAgentUIMessage[] = [
      {
        id: "a1",
        role: "assistant",
        parts: [{ type: "text", text: "Hello world, extra streamed content" }],
      },
    ];

    const merged = mergePreservingLocalWork(serverMsgs, localMsgs);
    expect(merged.length).toBe(1);
    expect(merged[0]?.id).toBe("a1");
    // Should have both parts merged/deduped
    const texts = merged[0]?.parts
      .filter((p) => p.type === "text")
      .map((p) => (p as { text: string }).text);
    expect(texts).toContain("Hello world, extra streamed content");
  });

  test("database terminal error cannot be overridden by a conflicting local tool success", () => {
    const failed = {
      type: "dynamic-tool" as const,
      toolName: "shell",
      toolCallId: "call-1",
      state: "output-error" as const,
      input: { cmd: "pwd" },
      errorText: "Disconnected",
    };
    const stale = {
      type: "dynamic-tool" as const,
      toolName: "shell",
      toolCallId: "call-1",
      state: "output-available" as const,
      input: { cmd: "pwd" },
      output: "old result",
    };
    const server: WebAgentUIMessage = {
      id: "a1",
      role: "assistant",
      parts: [failed],
    };
    const local: WebAgentUIMessage = { ...server, parts: [stale] };
    expect(mergePreservingLocalWork([server], [local])[0]?.parts).toEqual([
      failed,
    ]);
  });
  test("preserves local assistant tool call output when server errored", () => {
    const serverMsgs: WebAgentUIMessage[] = [
      {
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Run ls" }],
      },
    ];

    const localMsgs: WebAgentUIMessage[] = [
      {
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Run ls" }],
      },
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "dynamic-tool" as const,
            toolName: "task",
            state: "output-available" as const,
            toolCallId: "call_123",
            input: { command: "ls" },
            output: { summary: "file1.txt\nfile2.txt" },
          },
        ],
      },
    ];

    const merged = mergePreservingLocalWork(serverMsgs, localMsgs);
    expect(merged.length).toBe(2);
    expect(merged[1]?.id).toBe("a1");
    expect(merged[1]?.parts.length).toBe(1);
  });

  test("preserves usage, token counts, and cost metadata when merging server and local messages", () => {
    const serverMsgs: WebAgentUIMessage[] = [
      {
        id: "a1",
        role: "assistant",
        parts: [{ type: "text", text: "Partial text" }],
        metadata: {
          selectedModelId: "claude-3-7-sonnet",
        },
      },
    ];

    const localMsgs: WebAgentUIMessage[] = [
      {
        id: "a1",
        role: "assistant",
        parts: [{ type: "text", text: "Partial text" }],
        metadata: {
          totalMessageCost: 0.0125,
          totalMessageUsage: {
            inputTokens: 1200,
            outputTokens: 350,
            totalTokens: 1550,
            inputTokenDetails: {
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              noCacheTokens: 1200,
            },
            outputTokenDetails: { textTokens: 350, reasoningTokens: 0 },
          },
        },
      },
    ];

    const merged = mergePreservingLocalWork(serverMsgs, localMsgs);
    expect(merged.length).toBe(1);
    expect(merged[0]?.metadata?.totalMessageCost).toBe(0.0125);
    expect(merged[0]?.metadata?.totalMessageUsage?.totalTokens).toBe(1550);
    expect(merged[0]?.metadata?.selectedModelId).toBe("claude-3-7-sonnet");
  });

  test("keeps an expressly marked server fallback after local work for the stop row", () => {
    const setupErrorText =
      "The model request was interrupted before finishing. Send your next message or switch models if the issue persists.";
    const receipt = createSyntheticTerminalTextReceipt(
      "fixture",
      "setup-error",
      setupErrorText,
    );
    const marked = syntheticTerminalTextPart(receipt);
    const serverMsgs: WebAgentUIMessage[] = [
      {
        id: "a1",
        role: "assistant",
        parts: [marked],
        metadata: { turnError: setupErrorText, syntheticTerminalText: receipt },
      },
    ];
    const localMsgs: WebAgentUIMessage[] = [
      {
        id: "a1",
        role: "assistant",
        parts: [
          { type: "reasoning", text: "Inspecting chat workflow..." },
          { type: "text", text: "Let's check lines 1500-1750." },
        ],
      },
    ];

    const merged = mergePreservingLocalWork(serverMsgs, localMsgs);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.parts).toEqual([
      { type: "reasoning", text: "Inspecting chat workflow..." },
      { type: "text", text: "Let's check lines 1500-1750." },
      marked,
    ]);
    expect(merged[0]?.metadata?.turnError).toBe(setupErrorText);
    expect(
      resolveSyntheticTerminalTextIndex(merged[0]?.metadata, merged[0]?.parts),
    ).toBe(2);
    // Lost acknowledgement may leave matching real text in the browser. It
    // remains separate from the server receipt even when wording is equal.
    const real = { type: "text" as const, text: setupErrorText };
    const matchingLocal = [
      { ...localMsgs[0]!, parts: [...localMsgs[0]!.parts, real] },
    ];
    const matchingMerged = mergePreservingLocalWork(
      serverMsgs,
      matchingLocal,
    )[0]!;
    expect(matchingMerged.parts).toContainEqual(real);
    expect(matchingMerged.parts).toContainEqual(marked);
    expect(
      resolveSyntheticTerminalTextIndex(
        matchingMerged.metadata,
        matchingMerged.parts,
      ),
    ).toBe(3);
    // Legacy prose without a receipt can never be promoted to a synthetic part.
    const legacy = mergePreservingLocalWork(
      [{ ...serverMsgs[0]!, parts: [real], metadata: undefined }],
      localMsgs,
    )[0]!;
    expect(legacy.parts).toContainEqual(real);
    expect(legacy.metadata?.turnError).toBeUndefined();
  });

  test("never duplicates multi-step text and tool parts when server and local share the same assistant message", () => {
    const toolPart = {
      type: "tool-bash" as const,
      toolCallId: "call_99",
      state: "output-available" as const,
      input: { command: "echo hi" },
      output: { stdout: "hi", exitCode: 0 },
    } as unknown as WebAgentUIMessage["parts"][number];

    const serverMsgs: WebAgentUIMessage[] = [
      {
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Run echo" }],
      },
      {
        id: "a1",
        role: "assistant",
        parts: [
          { type: "text", text: "Running command." },
          toolPart,
          { type: "text", text: "All done." },
        ],
      },
    ];

    const localMsgs: WebAgentUIMessage[] = [
      {
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Run echo" }],
      },
      {
        id: "a1",
        role: "assistant",
        parts: [
          { type: "text", text: "Running command." },
          toolPart,
          { type: "text", text: "All done." },
        ],
      },
    ];

    const merged = mergePreservingLocalWork(serverMsgs, localMsgs);
    expect(merged).toHaveLength(2);
    expect(merged[1]?.parts).toHaveLength(3);
    expect(
      merged[1]?.parts
        .filter((p) => p.type === "text")
        .map((p) => (p as { text: string }).text),
    ).toEqual(["Running command.", "All done."]);
  });

  test("does not duplicate user data-snippet or file parts across repeated merges", () => {
    const serverMsgs: WebAgentUIMessage[] = [
      {
        id: "u-snippet",
        role: "user",
        parts: [
          {
            type: "data-snippet",
            id: "snip-1",
            data: { filename: "pasted.log", content: "line1\nline2" },
          },
          {
            type: "file",
            mediaType: "image/png",
            url: "https://example.com/a.png",
            filename: "a.png",
          },
        ],
      },
    ];

    let localMsgs: WebAgentUIMessage[] = structuredClone(serverMsgs);
    for (let i = 0; i < 4; i++) {
      localMsgs = mergePreservingLocalWork(serverMsgs, localMsgs);
    }

    expect(localMsgs).toHaveLength(1);
    expect(localMsgs[0]?.parts).toHaveLength(2);
    expect(
      localMsgs[0]?.parts.filter((p) => p.type === "data-snippet"),
    ).toHaveLength(1);
    expect(localMsgs[0]?.parts.filter((p) => p.type === "file")).toHaveLength(
      1,
    );
  });
});

test("unresolved cost observation is not replaced by a stale estimate during synchronization", () => {
  const base = {
    id: "a1",
    role: "assistant" as const,
    parts: [{ type: "text" as const, text: "Saved" }],
  };
  const stale = { ...base, metadata: { totalMessageCost: 0.25 } };
  const unknown: WebAgentUIMessage = {
    ...base,
    metadata: { usageCostUnverified: true },
  };
  const partial: WebAgentUIMessage = {
    ...base,
    metadata: { usageCostUnverified: true, totalMessageCost: 0.00001 },
  };
  for (const [server, local] of [
    [unknown, stale],
    [stale, unknown],
  ] as const) {
    const result = mergePreservingLocalWork([server], [local])[0]?.metadata;
    expect(result?.usageCostUnverified).toBe(true);
    expect(result?.totalMessageCost).toBeUndefined();
  }
  expect(
    mergePreservingLocalWork([partial], [stale])[0]?.metadata?.totalMessageCost,
  ).toBe(0.00001);
});
