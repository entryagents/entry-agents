import { describe, expect, test } from "bun:test";
import { normalizeToolCallSignature, TurnLoopGuard } from "./loop-guard";

describe("TurnLoopGuard", () => {
  test("warns on 3rd identical call and breaks on 4th within the sliding window", () => {
    const guard = new TurnLoopGuard();
    const sig = normalizeToolCallSignature("bash", { command: "pnpm test" });

    expect(guard.recordStep([{ toolName: "bash", signature: sig }])).toEqual({
      action: "continue",
    });
    expect(guard.recordStep([{ toolName: "bash", signature: sig }])).toEqual({
      action: "continue",
    });
    expect(
      guard.recordStep([{ toolName: "bash", signature: sig }]).action,
    ).toBe("warn");
    expect(
      guard.recordStep([{ toolName: "bash", signature: sig }]).action,
    ).toBe("break");
  });

  test("distinct read-only exploration is not a repeated loop", () => {
    const guard = new TurnLoopGuard();
    for (let i = 0; i < 60; i++) {
      const signature = normalizeToolCallSignature("read", {
        path: `file-${i}.ts`,
      });
      expect(guard.recordStep([{ toolName: "read", signature }]).action).toBe(
        "continue",
      );
    }
  });

  test("cyclic read-only exploration still warns and stops without novel inputs", () => {
    const guard = new TurnLoopGuard();
    const read = (index: number) => ({
      toolName: "read",
      signature: normalizeToolCallSignature("read", {
        path: `file-${index}.ts`,
      }),
    });
    for (let i = 0; i < 12; i++) {
      expect(guard.recordStep([read(i)]).action).toBe("continue");
    }
    for (let i = 0; i < 11; i++) {
      expect(guard.recordStep([read(i)]).action).toBe("continue");
    }
    expect(guard.recordStep([read(11)]).action).toBe("warn");
    expect(guard.recordStep([read(0)]).action).toBe("continue");
    expect(guard.recordStep([read(1)]).action).toBe("continue");
    expect(guard.recordStep([read(2)]).action).toBe("break");
  });

  test("novel read resets the stale read-only streak", () => {
    const guard = new TurnLoopGuard();
    const read = (index: number) => ({
      toolName: "read",
      signature: normalizeToolCallSignature("read", {
        path: `file-${index}.ts`,
      }),
    });
    for (let i = 0; i < 12; i++) guard.recordStep([read(i)]);
    for (let i = 0; i < 11; i++) guard.recordStep([read(i)]);
    expect(guard.recordStep([read(12)]).action).toBe("continue");
    expect(guard.recordStep([read(11)]).action).toBe("continue");
  });

  test("guard notices do not disclose tool arguments", () => {
    const guard = new TurnLoopGuard();
    const signature = normalizeToolCallSignature("bash", {
      command: "example-command-and-private-value",
    });
    const tool = { toolName: "bash", signature };
    guard.recordStep([tool]);
    guard.recordStep([tool]);
    const warning = guard.recordStep([tool]);
    const stopped = guard.recordStep([tool]);
    expect(warning.action).toBe("warn");
    expect(stopped.action).toBe("break");
    expect(JSON.stringify([warning, stopped])).not.toContain(
      "example-command-and-private-value",
    );
  });

  test("decays old calls across a multi-hour run so periodic pnpm test never falsely breaks", () => {
    const guard = new TurnLoopGuard();
    const testSig = normalizeToolCallSignature("bash", {
      command: "pnpm test",
    });

    // Simulate 100 steps where `pnpm test` runs every 10 steps interspersed with edits
    for (let i = 0; i < 100; i++) {
      const tc =
        i % 10 === 0
          ? { toolName: "bash", signature: testSig }
          : {
              toolName: "edit",
              signature: normalizeToolCallSignature("edit", {
                filePath: `src/file-${i}.ts`,
              }),
            };
      const decision = guard.recordStep([tc]);
      expect(decision.action).toBe("continue");
    }
  });
});

describe("normalizeToolCallSignature", () => {
  test("recognizes reordered keys including nested objects in arrays", () => {
    const a = {
      command: "pnpm test",
      options: { timeoutMs: 5000, cwd: "/repo" },
      metadata: [{ a: 1, b: 2 }],
    };
    const b = {
      metadata: [{ b: 2, a: 1 }],
      options: { cwd: "/repo", timeoutMs: 5000 },
      command: "pnpm test",
    };
    expect(normalizeToolCallSignature("bash", a)).toBe(
      normalizeToolCallSignature("bash", b),
    );

    const guard = new TurnLoopGuard();
    const actions = [a, b, a, b].map((input) =>
      guard.recordStep([
        {
          toolName: "bash",
          signature: normalizeToolCallSignature("bash", input),
        },
      ]),
    );
    expect(actions.map((outcome) => outcome.action)).toEqual([
      "continue",
      "continue",
      "warn",
      "break",
    ]);
  });

  test("preserves array order, scalar values, and different read paths", () => {
    const sig = (input: unknown) => normalizeToolCallSignature("read", input);
    expect(sig({ paths: ["a", "b"] })).not.toBe(sig({ paths: ["b", "a"] }));
    expect(sig({ path: "a", start: 1 })).not.toBe(sig({ path: "a", start: 2 }));
    expect(sig({ path: "a" })).not.toBe(sig({ path: "b" }));

    const guard = new TurnLoopGuard();
    for (let index = 0; index < 10; index++) {
      expect(
        guard.recordStep([
          { toolName: "read", signature: sig({ path: `file-${index}.ts` }) },
        ]).action,
      ).toBe("continue");
    }
  });

  test("preserves the existing serialization semantics for optional and inbox inputs", () => {
    expect(normalizeToolCallSignature("read", null)).toBe(
      normalizeToolCallSignature("read", {}),
    );
    expect(
      normalizeToolCallSignature("read", { path: "a", b: undefined }),
    ).toBe(normalizeToolCallSignature("read", { path: "a" }));
    expect(
      normalizeToolCallSignature("inbox", { action: "list", limit: 10 }),
    ).toBe(normalizeToolCallSignature("inbox", { action: "list", limit: 30 }));
    expect(normalizeToolCallSignature("inbox", { action: "list" })).not.toBe(
      normalizeToolCallSignature("inbox", { action: "check" }),
    );
  });
});
