import { describe, expect, test } from "bun:test";
import type { ModelMessage } from "ai";
import { estimatedHistoryTokens } from "./continuation";
import {
  buildEmergencyCompactionHistory,
  buildFallbackCompactionSummary,
  buildOlderMessagesDigest,
} from "./helpers";

const CASES = 100;
const user = (content: string): ModelMessage => ({ role: "user", content });
const assistant = (content: string): ModelMessage => ({
  role: "assistant",
  content,
});
function call(id: string, command: string): ModelMessage {
  return {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolName: "bash",
        toolCallId: id,
        input: { command, path: "apps/web/auth.ts" },
      },
    ],
  };
}
function result(id: string, value: string, error = false): ModelMessage {
  return {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolName: "bash",
        toolCallId: id,
        output: { type: error ? "error-text" : "text", value },
      },
    ],
  };
}
function noise(i: number) {
  return Array.from({ length: 100 + (i % 30) }, (_, j) =>
    assistant(`routine exploration ${j}: ${"reading code ".repeat(85)}`),
  );
}
function longHistory(i: number) {
  return [
    user(`INITIAL_GOAL_${i}: repair authentication`),
    ...noise(i),
    user(`MIDDLE_CONSTRAINT_${i}: no new dependencies`),
    ...noise(i),
    call(`build-${i}`, "bun test"),
    result(`build-${i}`, `TEST_VERDICT_${i}: failed with TS2322`, true),
    ...noise(i),
  ];
}

describe("1000 offline context quality cases (10 cohorts × 100)", () => {
  test("preserves middle user requirement under bounded digest", () => {
    for (let i = 0; i < CASES; i++) {
      const digest = buildOlderMessagesDigest(longHistory(i));
      expect(digest).toContain(`INITIAL_GOAL_${i}`);
      expect(digest).toContain(`MIDDLE_CONSTRAINT_${i}`);
      expect(digest).toContain(`TEST_VERDICT_${i}`);
      expect(digest.length).toBeLessThanOrEqual(28_000);
    }
  });
  test("preserves final error/verdict in oversized tool output", () => {
    for (let i = 0; i < CASES; i++) {
      const digest = buildOlderMessagesDigest([
        call(`deploy-${i}`, "deploy"),
        result(
          `deploy-${i}`,
          "x".repeat(80_000 + i * 19) + `FINAL_ERROR_${i}: permission denied`,
          true,
        ),
      ]);
      expect(digest).toContain(`FINAL_ERROR_${i}`);
      expect(digest).toContain(`id=deploy-${i} ERROR`);
      expect(digest).toContain("excerpt omitted");
    }
  });
  test("giant multipart assistant cannot exceed cap or erase a middle user constraint", () => {
    for (let i = 0; i < CASES; i++) {
      const multipart: ModelMessage = {
        role: "assistant",
        content: Array.from({ length: 100 + i }, () => ({
          type: "text" as const,
          text: "a".repeat(800),
        })),
      };
      const digest = buildOlderMessagesDigest([
        user(`goal-${i}`),
        multipart,
        user(`KEEP_CONSTRAINT_${i}`),
        multipart,
      ]);
      expect(digest.length).toBeLessThanOrEqual(28_000);
      expect(digest).toContain(`KEEP_CONSTRAINT_${i}`);
    }
  });
  test("emergency recovery preserves a long active request exactly", () => {
    for (let i = 0; i < CASES; i++) {
      const active = user(
        `CURRENT_REQUEST_${i}: ` +
          "unmodified requirement ".repeat(300) +
          ` END_${i}`,
      );
      const history = [
        user("previous goal"),
        assistant("done"),
        active,
        ...noise(i),
      ];
      const recovered = buildEmergencyCompactionHistory(
        history,
        history.length - 4,
      );
      expect(recovered).toContainEqual(active);
      expect(recovered.at(-1)).toEqual(history.at(-1));
    }
  });
  test("emergency recovery preserves consecutive user instructions in order", () => {
    for (let i = 0; i < CASES; i++) {
      const first = user(`new task ${i}`),
        second = user(`also test ${i}`),
        third = user(`don't commit ${i}`);
      const history = [
        user("old task"),
        assistant("done"),
        first,
        second,
        third,
        ...noise(i),
      ];
      const recovered = buildEmergencyCompactionHistory(
        history,
        history.length - 4,
      );
      expect(recovered.slice(1, 4)).toEqual([first, second, third]);
    }
  });
  test("emergency split backs up to preserve call and result together", () => {
    for (let i = 0; i < CASES; i++) {
      const command = call(`once-${i}`, "deploy once"),
        outcome = result(`once-${i}`, "already deployed");
      const history = [
        user("Deploy just once"),
        ...noise(i),
        command,
        outcome,
        assistant("continue"),
      ];
      const recovered = buildEmergencyCompactionHistory(
        history,
        history.length - 2,
      );
      expect(recovered.slice(-3)).toEqual([
        command,
        outcome,
        assistant("continue"),
      ]);
    }
  });
  test("fallback retains original goal and latest corrections", () => {
    for (let i = 0; i < CASES; i++) {
      const messages = [
        user(`ORIGINAL_${i}`),
        ...Array.from({ length: 7 }, (_, j) => user(`revision-${j}-${i}`)),
        user(`LAST_CORRECTION_${i}`),
      ];
      const fallback = buildFallbackCompactionSummary(messages);
      expect(fallback).toContain(`ORIGINAL_${i}`);
      expect(fallback).toContain(`LAST_CORRECTION_${i}`);
    }
  });
  test("prior checkpoint remains advisory, not misidentified as a new goal", () => {
    for (let i = 0; i < CASES; i++) {
      const previous = user(
        `<compaction-checkpoint>\nPREVIOUS_DECISION_${i}\n</compaction-checkpoint>`,
      );
      const summary = buildFallbackCompactionSummary([
        previous,
        user(`NEXT_GOAL_${i}`),
      ]);
      expect(summary).toContain("Prior checkpoint (advisory");
      expect(summary).toContain(`PREVIOUS_DECISION_${i}`);
      expect(summary).toContain(`Original request: NEXT_GOAL_${i}`);
    }
  });
  test("fallback retains typed errors and verified side-effect result without claiming a file edit", () => {
    for (let i = 0; i < CASES; i++) {
      const messages = [
        user("Deploy only once"),
        call(`test-${i}`, "bun test"),
        result(`test-${i}`, `TEST_FAILED_${i}`, true),
        call(`deploy-${i}`, "deploy"),
        result(`deploy-${i}`, `DEPLOYED_${i}`),
      ];
      const fallback = buildFallbackCompactionSummary(messages);
      expect(fallback).toContain(`TEST_FAILED_${i}`);
      expect(fallback).toContain(`DEPLOYED_${i}`);
      expect(fallback).toContain("not proof of modification");
      expect(fallback).toContain("apps/web/auth.ts");
    }
  });
  test("deterministic projection remains smaller, ordered, immutable, and independent of model calls", () => {
    for (let i = 0; i < CASES; i++) {
      const original = longHistory(i);
      const frozen = JSON.stringify(original);
      const recovered = buildEmergencyCompactionHistory(
        original,
        original.length - 4,
      );
      expect(JSON.stringify(original)).toBe(frozen);
      expect(
        buildEmergencyCompactionHistory(original, original.length - 4),
      ).toEqual(recovered);
      expect(estimatedHistoryTokens(recovered)).toBeLessThan(
        estimatedHistoryTokens(original) * 0.35,
      );
    }
  });
});
