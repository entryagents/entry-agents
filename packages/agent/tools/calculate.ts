import { tool } from "ai";
import { z } from "zod";

const MATH_CONSTANTS: Record<string, number> = {
  pi: Math.PI,
  e: Math.E,
};

const MATH_FUNCTIONS: Record<string, (...args: number[]) => number> = {
  sqrt: (x) => Math.sqrt(x),
  abs: (x) => Math.abs(x),
  round: (x, digits = 0) => {
    const factor = 10 ** digits;
    return Math.round(x * factor) / factor;
  },
  floor: (x) => Math.floor(x),
  ceil: (x) => Math.ceil(x),
  min: (...args) => Math.min(...args),
  max: (...args) => Math.max(...args),
  pow: (a, b) => a ** b,
  log: (x) => Math.log10(x),
  ln: (x) => Math.log(x),
  exp: (x) => Math.exp(x),
};

type Token =
  | { type: "number"; value: number }
  | { type: "ident"; value: string }
  | { type: "op"; value: string }
  | { type: "lparen" }
  | { type: "rparen" }
  | { type: "comma" };

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let numStr = "";
      while (i < expr.length && /[0-9._eE+-]/.test(expr[i]!)) {
        const c = expr[i]!;
        if ((c === "+" || c === "-") && !/[eE]/.test(numStr.at(-1) ?? "")) {
          break;
        }
        if (c !== "_") numStr += c;
        i += 1;
      }
      const value = Number(numStr);
      if (!Number.isFinite(value)) {
        throw new Error(`Invalid number "${numStr}"`);
      }
      tokens.push({ type: "number", value });
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let ident = "";
      while (i < expr.length && /[a-zA-Z0-9_]/.test(expr[i]!)) {
        ident += expr[i]!;
        i += 1;
      }
      tokens.push({ type: "ident", value: ident.toLowerCase() });
      continue;
    }
    if ("+-*/^%".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ type: "lparen" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "rparen" });
      i += 1;
      continue;
    }
    if (ch === ",") {
      tokens.push({ type: "comma" });
      i += 1;
      continue;
    }
    throw new Error(`Unexpected character "${ch}"`);
  }
  return tokens;
}

export function evaluateMathExpression(expr: string): number {
  const tokens = tokenize(expr);
  let pos = 0;

  function peek(): Token | undefined {
    return tokens[pos];
  }

  function consume(): Token {
    const t = tokens[pos];
    if (!t) throw new Error("Unexpected end of expression");
    pos += 1;
    return t;
  }

  function parseExpression(): number {
    let left = parseTerm();
    while (
      peek()?.type === "op" &&
      ((peek() as { value: string }).value === "+" ||
        (peek() as { value: string }).value === "-")
    ) {
      const op = (consume() as { value: string }).value;
      const right = parseTerm();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  }

  function parseTerm(): number {
    let left = parsePower();
    while (
      peek()?.type === "op" &&
      ["*", "/", "%"].includes((peek() as { value: string }).value)
    ) {
      const op = (consume() as { value: string }).value;
      const right = parsePower();
      if (op === "*") left *= right;
      else if (op === "/") {
        if (right === 0) throw new Error("Division by zero");
        left /= right;
      } else {
        if (right === 0) throw new Error("Modulo by zero");
        left %= right;
      }
    }
    return left;
  }

  function parsePower(): number {
    const base = parseUnary();
    if (peek()?.type === "op" && (peek() as { value: string }).value === "^") {
      consume();
      const exponent = parsePower();
      return base ** exponent;
    }
    return base;
  }

  function parseUnary(): number {
    if (peek()?.type === "op" && (peek() as { value: string }).value === "-") {
      consume();
      return -parseUnary();
    }
    if (peek()?.type === "op" && (peek() as { value: string }).value === "+") {
      consume();
      return parseUnary();
    }
    return parsePrimary();
  }

  function parsePrimary(): number {
    const t = peek();
    if (!t) throw new Error("Unexpected end of expression");
    if (t.type === "number") {
      consume();
      return t.value;
    }
    if (t.type === "lparen") {
      consume();
      const val = parseExpression();
      if (consume().type !== "rparen") {
        throw new Error("Missing closing parenthesis");
      }
      return val;
    }
    if (t.type === "ident") {
      consume();
      if (peek()?.type === "lparen") {
        consume();
        const fn = MATH_FUNCTIONS[t.value];
        if (!fn) throw new Error(`Unknown function "${t.value}"`);
        const args: number[] = [];
        if (peek()?.type !== "rparen") {
          args.push(parseExpression());
          while (peek()?.type === "comma") {
            consume();
            args.push(parseExpression());
          }
        }
        if (consume().type !== "rparen") {
          throw new Error(`Missing closing parenthesis for ${t.value}()`);
        }
        return fn(...args);
      }
      const constant = MATH_CONSTANTS[t.value];
      if (constant !== undefined) {
        return constant;
      }
      throw new Error(`Unknown identifier "${t.value}"`);
    }
    throw new Error("Invalid expression syntax");
  }

  const result = parseExpression();
  if (pos !== tokens.length) {
    throw new Error("Unexpected trailing tokens in expression");
  }
  if (!Number.isFinite(result)) {
    throw new Error("Expression evaluated to a non-finite number");
  }
  return result;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx]!;
}

export const calculateInputSchema = z.object({
  expression: z
    .string()
    .max(500)
    .optional()
    .describe(
      "Math expression to evaluate safely without a sandbox (e.g. '44.83 * 0.002304 * 14', 'round(1000 * pow(1.08, 5), 2)').",
    ),
  dataset: z
    .array(z.number().finite())
    .max(10_000)
    .optional()
    .describe(
      "Optional numeric array to compute summary statistics (count, sum, mean, median, min, max, p90, p95, p99).",
    ),
});

export type CalculateInput = z.infer<typeof calculateInputSchema>;

export const calculateTool = tool({
  description:
    "Fast, sandbox-free math and statistics calculator. Use this for exact arithmetic, pricing/cost math, percentages, compound growth, or dataset statistics without booting a sandbox.",
  inputSchema: calculateInputSchema,
  execute: async ({ expression, dataset }) => {
    try {
      const output: Record<string, unknown> = { success: true };

      if (expression && expression.trim().length > 0) {
        const value = evaluateMathExpression(expression);
        output.expression = expression;
        output.result = value;
      }

      if (dataset && dataset.length > 0) {
        const sorted = [...dataset].sort((a, b) => a - b);
        const sum = sorted.reduce((acc, n) => acc + n, 0);
        const mid = Math.floor(sorted.length / 2);
        const median =
          sorted.length % 2 === 1
            ? sorted[mid]!
            : (sorted[mid - 1]! + sorted[mid]!) / 2;

        output.stats = {
          count: sorted.length,
          sum,
          mean: sum / sorted.length,
          median,
          min: sorted[0]!,
          max: sorted[sorted.length - 1]!,
          p90: percentile(sorted, 90),
          p95: percentile(sorted, 95),
          p99: percentile(sorted, 99),
        };
      }

      if (!expression && (!dataset || dataset.length === 0)) {
        return {
          success: false,
          error: "Provide an expression or a non-empty dataset.",
        };
      }

      return output;
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  },
});
