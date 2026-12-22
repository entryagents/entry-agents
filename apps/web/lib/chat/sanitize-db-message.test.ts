import { describe, expect, test } from "bun:test";
import type { WebAgentUIMessage } from "@/app/types";
import {
  buildScrubbedFallbackMessage,
  extractPostgresErrorInfo,
  isPostgresEncodingError,
  sanitizeMessageForDatabase,
  sanitizePostgresJsonValue,
  stripPostgresUnsafeUnicode,
} from "./sanitize-db-message";

function makeMessage(
  parts: unknown[],
  metadata?: Record<string, unknown>,
): WebAgentUIMessage {
  return {
    id: "msg-test-1",
    role: "assistant",
    parts: parts as WebAgentUIMessage["parts"],
    ...(metadata ? { metadata } : {}),
  } as WebAgentUIMessage;
}

describe("stripPostgresUnsafeUnicode", () => {
  test("returns identical reference for clean ASCII and multibyte UTF-8 text", () => {
    const clean = "Hello 🌍 café 日本語 Ìbàdàn — all valid UTF-8 & emoji 🚀👨‍👩‍👧‍👦";
    expect(stripPostgresUnsafeUnicode(clean)).toBe(clean);
  });

  test("strips embedded NUL bytes (\\u0000) everywhere in string", () => {
    expect(stripPostgresUnsafeUnicode("\u0000abc\u0000def\u0000")).toBe(
      "abcdef",
    );
    expect(
      stripPostgresUnsafeUnicode("%PDF-1.4\u0000\x00stream\u0000end"),
    ).toBe("%PDF-1.4streamend");
  });

  test("replaces lone high and lone low UTF-16 surrogates while preserving valid pairs", () => {
    const loneHigh = "before\uD83Dafter";
    const loneLow = "before\uDE00after";
    const reversed = "before\uDE00\uD83Dafter";
    const trailingHigh = "end\uD83D";
    const validPair = "ok \uD83D\uDE80 rocket";

    expect(stripPostgresUnsafeUnicode(loneHigh)).toBe("before\uFFFDafter");
    expect(stripPostgresUnsafeUnicode(loneLow)).toBe("before\uFFFDafter");
    expect(stripPostgresUnsafeUnicode(reversed)).toBe(
      "before\uFFFD\uFFFDafter",
    );
    expect(stripPostgresUnsafeUnicode(trailingHigh)).toBe("end\uFFFD");
    expect(stripPostgresUnsafeUnicode(validPair)).toBe(validPair);
  });

  test("handles mixed NUL bytes, valid surrogate pairs, and lone surrogates together", () => {
    const input = "A\u0000🚀\uD83D\u0000B\uDE00🎉\u0000";
    expect(stripPostgresUnsafeUnicode(input)).toBe("A🚀\uFFFDB\uFFFD🎉");
  });
});

describe("sanitizePostgresJsonValue", () => {
  test("recursively scrubs nested objects, arrays, and object keys", () => {
    const input = {
      "bad\u0000key": [
        "x\u0000y",
        { nested: "ok\uD83D", count: 42, flag: true },
      ],
      clean: "unchanged",
      date: new Date("2026-12-17T00:00:00Z"),
      nil: null,
    };
    const out = sanitizePostgresJsonValue(input) as Record<string, unknown>;
    expect(out.badkey).toEqual([
      "xy",
      { nested: "ok\uFFFD", count: 42, flag: true },
    ]);
    expect(out.clean).toBe("unchanged");
    expect(out.date).toBeInstanceOf(Date);
    expect(out.nil).toBeNull();
  });

  test("preserves object identity when tree contains no unsafe unicode", () => {
    const input = { a: 1, b: ["hello", { c: "🚀" }] };
    expect(sanitizePostgresJsonValue(input)).toBe(input);
  });

  test("handles circular references without infinite recursion", () => {
    const a: Record<string, unknown> = { name: "x\u0000" };
    a.self = a;
    const out = sanitizePostgresJsonValue(a) as Record<string, unknown>;
    expect(out.name).toBe("x");
    expect(out.self).toBe("[Circular]");
  });
});

describe("sanitizeMessageForDatabase", () => {
  test("strips NUL bytes from bash/read/archive tool outputs, inputs, text, reasoning, and metadata", () => {
    const msg = makeMessage(
      [
        { type: "reasoning", text: "Inspecting\u0000 file" },
        {
          type: "tool-archive_tool",
          toolCallId: "tc-1",
          state: "output-available",
          input: { path: "archive.zip\u0000" },
          output: {
            stdout: "PK\u0003\u0004\u0000\u0000file.txt\u0000",
            stderr: "warn\uD83D",
          },
        },
        { type: "text", text: "Done\u0000 🚀" },
      ],
      { model: "test\u0000model", note: "lone\uDE00surrogate" },
    );

    const sanitized = sanitizeMessageForDatabase(msg);
    const json = JSON.stringify(sanitized);
    expect(json).not.toContain("\\u0000");
    expect(json).not.toContain('\\ud83d"');
    expect(json).not.toContain("\\ude00");
    expect(json).toContain("🚀");
    expect((sanitized.metadata as Record<string, unknown>).model).toBe(
      "testmodel",
    );
  });

  test("repairs lone high surrogate created when 64KB truncation bisects an emoji", () => {
    // Index 65535 is the high surrogate of 🚀 (U+1F680), index 65536 is the low surrogate
    const payload = "a".repeat(65_535) + "🚀" + "b".repeat(100);
    const msg = makeMessage([
      {
        type: "tool-bash",
        toolCallId: "tc-2",
        state: "output-available",
        input: { command: "cat big.log" },
        output: payload,
      },
    ]);

    const sanitized = sanitizeMessageForDatabase(msg);
    const outStr = (sanitized.parts[0] as { output: string }).output;
    expect(outStr).toContain("...[output truncated for db storage]");
    // Verify zero unpaired surrogates remain
    for (let i = 0; i < outStr.length; i++) {
      const code = outStr.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = outStr.charCodeAt(i + 1);
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
        i++;
      } else {
        expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
      }
    }
  });

  test("strips large base64 images and redacts secrets alongside NUL scrubbing", () => {
    const fakeRedactor = {
      hasSecrets: () => true,
      redactUnknown: (val: unknown) =>
        JSON.parse(
          JSON.stringify(val).replaceAll("SECRET_TOKEN_123", "[REDACTED]"),
        ),
    };
    const msg = makeMessage([
      { type: "image", image: "data:image/png;base64," + "A".repeat(3000) },
      { type: "text", text: "Token is SECRET_TOKEN_123\u0000" },
    ]);

    const sanitized = sanitizeMessageForDatabase(msg, fakeRedactor as never);
    expect((sanitized.parts[0] as unknown as { image: string }).image).toBe(
      "[Media attached - binary omitted from db storage]",
    );
    expect((sanitized.parts[1] as { text: string }).text).toBe(
      "Token is [REDACTED]",
    );
  });
});

describe("extractPostgresErrorInfo & isPostgresEncodingError", () => {
  test("prefers deepest 5-char Postgres SQLSTATE over outer wrapper codes", () => {
    const innerPgErr = Object.assign(
      new Error("unsupported Unicode escape sequence"),
      {
        code: "22P05",
        detail: "\\u0000 cannot be converted to text.",
      },
    );
    const outerWrapper = Object.assign(new Error("Failed query"), {
      code: "WRAP1",
      cause: innerPgErr,
    });
    const info = extractPostgresErrorInfo(outerWrapper);
    expect(info.code).toBe("22P05");
    expect(info.detail).toContain("\\u0000");
    expect(isPostgresEncodingError(info)).toBe(true);
  });

  test("matches 22P05, 22021, and JSON/Unicode 22P02 while ignoring non-encoding 22P02", () => {
    expect(isPostgresEncodingError({ code: "22P05" })).toBe(true);
    expect(isPostgresEncodingError({ code: "22021" })).toBe(true);
    expect(
      isPostgresEncodingError({
        code: "22P02",
        message: "invalid input syntax for type json",
      }),
    ).toBe(true);
    expect(
      isPostgresEncodingError({
        code: "22P02",
        message: 'invalid input syntax for type uuid: "not-a-uuid"',
      }),
    ).toBe(false);
  });
});

describe("buildScrubbedFallbackMessage & key collision safety", () => {
  test("disambiguates colliding sanitized keys instead of silently overwriting", () => {
    const input = { a: "keep-plain", "a\u0000": "keep-nul" };
    const clean = sanitizePostgresJsonValue(input) as Record<string, string>;
    expect(clean.a).toBe("keep-plain");
    expect(clean.a__dup1).toBe("keep-nul");
  });

  test("sanitizes part.type, generates unique toolCallIds, preserves unfinished states and non-tool parts", () => {
    const rawMsg = {
      id: "msg\u0000-1",
      role: "assistant" as const,
      parts: [
        { type: "text", text: "Hello\u0000world" },
        {
          type: "tool-bash\u0000",
          state: "input-streaming",
          input: { command: "echo\u0000hi" },
        },
        {
          type: "tool-read",
          state: "approval-requested",
          input: { path: "foo" },
        },
        {
          type: "tool-edit",
          toolCallId: "tc\u0000-3",
          state: "output-error",
          input: {},
          errorText: "boom\u0000",
        },
        {
          type: "data-custom",
          data: { note: "keep\u0000me" },
        },
      ],
    } as unknown as WebAgentUIMessage;

    const fb = buildScrubbedFallbackMessage(rawMsg);
    expect(fb.id).toBe("msg-1");
    expect(fb.parts.length).toBe(5);
    const p1 = fb.parts[1] as unknown as Record<string, unknown>;
    const p2 = fb.parts[2] as unknown as Record<string, unknown>;
    const p3 = fb.parts[3] as unknown as Record<string, unknown>;
    const p4 = fb.parts[4] as unknown as Record<string, unknown>;
    expect(p1.type).toBe("tool-bash");
    expect(p1.state).toBe("input-streaming");
    expect(p1.output).toBeUndefined();
    expect(p1.toolCallId).toBe("scrubbed-tool-call-1");
    expect(p2.state).toBe("approval-requested");
    expect(p2.toolCallId).toBe("scrubbed-tool-call-2");
    expect(p1.toolCallId).not.toBe(p2.toolCallId);
    expect(p3.toolCallId).toBe("tc-3");
    expect(p3.state).toBe("output-error");
    expect(p3.errorText).toBe(
      "[Tool error omitted due to unsupported encoding]",
    );
    expect(p4.type).toBe("data-custom");
    expect((p4.data as Record<string, string>).note).toBe("keepme");
  });
  test("preserves clean keys when a dirty key appears earlier in insertion order", () => {
    const input = { "a\u0000": "dirty", a: "clean" };
    const clean = sanitizePostgresJsonValue(input) as Record<string, string>;
    expect(clean.a).toBe("clean");
    expect(clean.a__dup1).toBe("dirty");
  });

  test("caps deep nesting without throwing RangeError on pathological payloads", () => {
    let deep: Record<string, unknown> = { leaf: "ok\u0000" };
    for (let i = 0; i < 200; i++) {
      deep = { child: deep };
    }
    const clean = sanitizePostgresJsonValue(deep);
    expect(JSON.stringify(clean)).toContain("[Max nesting depth exceeded]");
  });

  test("strips base64 binary images and scrubs top-level fields in buildScrubbedFallbackMessage", () => {
    const rawMsg = {
      id: "msg-fb",
      role: "assistant" as const,
      customField: "top\u0000level",
      parts: [
        { type: "image", image: "data:image/png;base64," + "A".repeat(4000) },
        { type: "text", text: "ok" },
      ],
    } as unknown as WebAgentUIMessage;
    const fb = buildScrubbedFallbackMessage(rawMsg) as unknown as {
      customField: string;
      parts: Array<{ type: string; image?: string }>;
    };
    expect(fb.customField).toBe("toplevel");
    expect(fb.parts[0]?.image).toBe(
      "[Media attached - binary omitted from db storage]",
    );
  });

  test("buildScrubbedFallbackMessage defaults toolName for dynamic-tool parts", () => {
    const rawMsg = {
      id: "msg-dyn",
      role: "assistant" as const,
      parts: [
        { type: "dynamic-tool", toolCallId: "c1", state: "input-available" },
      ],
    } as unknown as WebAgentUIMessage;
    const fb = buildScrubbedFallbackMessage(rawMsg) as unknown as {
      parts: Array<{ type: string; toolName?: string }>;
    };
    expect(fb.parts[0]?.type).toBe("dynamic-tool");
    expect(fb.parts[0]?.toolName).toBe("unknown-tool");
  });
});
