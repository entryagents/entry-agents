import { describe, expect, test } from "bun:test";
import type { WebAgentUIMessage } from "@/app/types";
import { mergePreservingLocalWork } from "@/lib/chat/merge-preserving-local-work";
import { resolveToolElapsedStartMs } from "./elapsed";

describe("resolveToolElapsedStartMs", () => {
  test("uses server-persisted startedAt so reloads resume true elapsed time instead of resetting to 1s", () => {
    const nowMs = 1_765_260_000_000;
    const fiveMinutesAgo = nowMs - 5 * 60 * 1000;

    const resolved = resolveToolElapsedStartMs({
      toolCallId: "tool-long-running-1",
      startedAt: fiveMinutesAgo,
      nowMs,
    });

    expect(resolved).toBe(fiveMinutesAgo);
    expect(nowMs - resolved).toBe(5 * 60 * 1000);
  });

  test("falls back to nowMs when no server startedAt is present", () => {
    const nowMs = 1_765_260_000_000;
    const resolved = resolveToolElapsedStartMs({
      toolCallId: "tool-fresh-1",
      nowMs,
    });
    expect(resolved).toBe(nowMs);
  });

  test("mergePreservingLocalWork preserves earliest toolStartedAt timestamp per toolCallId", () => {
    const serverMsg: WebAgentUIMessage = {
      id: "msg-1",
      role: "assistant",
      parts: [{ type: "text", text: "Running install" }],
      metadata: {
        toolStartedAt: {
          "call-1": 1_765_259_700_000,
          "call-2": 1_765_259_800_000,
        },
      },
    };
    const localMsg: WebAgentUIMessage = {
      id: "msg-1",
      role: "assistant",
      parts: [{ type: "text", text: "Running install" }],
      metadata: {
        toolStartedAt: {
          "call-1": 1_765_259_750_000, // slightly later local observation
          "call-3": 1_765_259_900_000, // local-only tool
        },
      },
    };

    const merged = mergePreservingLocalWork([serverMsg], [localMsg]);
    expect(merged[0]?.metadata?.toolStartedAt).toEqual({
      "call-1": 1_765_259_700_000,
      "call-2": 1_765_259_800_000,
      "call-3": 1_765_259_900_000,
    });
  });
});
