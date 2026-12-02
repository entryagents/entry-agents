import { describe, expect, test } from "bun:test";
import { evaluateMathExpression } from "./calculate";

describe("evaluateMathExpression", () => {
  test("evaluates arithmetic, precedence, parentheses, and functions", () => {
    expect(evaluateMathExpression("2 + 3 * 4")).toBe(14);
    expect(evaluateMathExpression("(2 + 3) * 4")).toBe(20);
    expect(evaluateMathExpression("round(44.83 * 0.002304 * 14, 2)")).toBe(
      1.45,
    );
    expect(evaluateMathExpression("round(1000 * pow(1.08, 5), 2)")).toBe(
      1469.33,
    );
    expect(evaluateMathExpression("sqrt(144) + abs(-8)")).toBe(20);
  });

  test("rejects division by zero and unsafe characters", () => {
    expect(() => evaluateMathExpression("1 / 0")).toThrow("Division by zero");
    expect(() => evaluateMathExpression("process.exit(1)")).toThrow();
  });
});
