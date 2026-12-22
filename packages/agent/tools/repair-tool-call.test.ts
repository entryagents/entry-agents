import { describe, expect, test } from "bun:test";
import { repairMalformedToolCall } from "./repair-tool-call";

const AVAILABLE = new Set([
  "web_search",
  "github_read",
  "bash",
  "read",
  "mcp__rimbra__get_runtime_logs",
]);

describe("repairMalformedToolCall", () => {
  test("unwraps hallucinated tool_call wrapper to declared MCP or builtin tool", () => {
    const repaired = repairMalformedToolCall({
      toolCall: {
        type: "tool-call",
        toolCallId: "tc-1",
        toolName: "tool_call",
        input: JSON.stringify({
          toolName: "mcp__rimbra__get_runtime_logs",
          arguments: { limit: 50 },
        }),
      },
      availableToolNames: AVAILABLE,
    });
    expect(repaired).not.toBeNull();
    expect(repaired?.toolName).toBe("mcp__rimbra__get_runtime_logs");
    expect(JSON.parse(repaired!.input)).toEqual({ limit: 50 });
  });

  test("unwraps wrapper with stringified JSON arguments and also applies tool-specific fixes", () => {
    const repaired = repairMalformedToolCall({
      toolCall: {
        type: "tool-call",
        toolCallId: "tc-2",
        toolName: "call_tool",
        input: JSON.stringify({
          name: "web_search",
          args: JSON.stringify({ queries: ["q1", "q2", "q3", "q4"] }),
        }),
      },
      availableToolNames: AVAILABLE,
    });
    expect(repaired?.toolName).toBe("web_search");
    expect(JSON.parse(repaired!.input)).toEqual({
      queries: ["q1", "q2", "q3"],
    });
  });

  test("rejects wrapper targeting an undeclared tool", () => {
    const repaired = repairMalformedToolCall({
      toolCall: {
        type: "tool-call",
        toolCallId: "tc-3",
        toolName: "tool_call",
        input: JSON.stringify({
          toolName: "nonexistent_tool",
          arguments: {},
        }),
      },
      availableToolNames: AVAILABLE,
    });
    expect(repaired).toBeNull();
  });

  test("trims web_search >3 queries and converts singular query string", () => {
    const trimmed = repairMalformedToolCall({
      toolCall: {
        type: "tool-call",
        toolCallId: "tc-4",
        toolName: "web_search",
        input: JSON.stringify({
          queries: ["a", "b", "c", "d"],
          objective: "find grants",
        }),
      },
      availableToolNames: AVAILABLE,
    });
    expect(JSON.parse(trimmed!.input)).toEqual({
      queries: ["a", "b", "c"],
      objective: "find grants",
    });

    const singular = repairMalformedToolCall({
      toolCall: {
        type: "tool-call",
        toolCallId: "tc-5",
        toolName: "web_search",
        input: JSON.stringify({ query: "entry agents docs" }),
      },
      availableToolNames: AVAILABLE,
    });
    expect(JSON.parse(singular!.input)).toEqual({
      queries: ["entry agents docs"],
    });
  });

  test("clamps github_read limit (60, 5000, 0) and coerces stringified integers", () => {
    const overMax = repairMalformedToolCall({
      toolCall: {
        type: "tool-call",
        toolCallId: "tc-6",
        toolName: "github_read",
        input: JSON.stringify({
          action: "get_file",
          owner: "entryagents",
          repo: "entry-agents",
          path: "README.md",
          limit: 5000,
        }),
      },
      availableToolNames: AVAILABLE,
    });
    expect(JSON.parse(overMax!.input).limit).toBe(40);

    const stringLimit = repairMalformedToolCall({
      toolCall: {
        type: "tool-call",
        toolCallId: "tc-7",
        toolName: "github_read",
        input: JSON.stringify({
          action: "get_pr",
          owner: "entryagents",
          repo: "entry-agents",
          prNumber: "583",
          limit: "60",
        }),
      },
      availableToolNames: AVAILABLE,
    });
    expect(JSON.parse(stringLimit!.input)).toMatchObject({
      prNumber: 583,
      limit: 40,
    });
  });

  test("returns null for invalid JSON or already-valid tool call", () => {
    expect(
      repairMalformedToolCall({
        toolCall: {
          type: "tool-call",
          toolCallId: "tc-8",
          toolName: "web_search",
          input: "{not valid json",
        },
        availableToolNames: AVAILABLE,
      }),
    ).toBeNull();

    expect(
      repairMalformedToolCall({
        toolCall: {
          type: "tool-call",
          toolCallId: "tc-9",
          toolName: "web_search",
          input: JSON.stringify({ queries: ["a", "b"] }),
        },
        availableToolNames: AVAILABLE,
      }),
    ).toBeNull();
  });
  test("unwraps nested depth-2 hallucinated wrappers to a declared tool", () => {
    const repaired = repairMalformedToolCall({
      toolCall: {
        type: "tool-call",
        toolCallId: "tc-nested",
        toolName: "tool_call",
        input: JSON.stringify({
          toolName: "call_tool",
          arguments: JSON.stringify({
            name: "web_search",
            args: { query: "nested wrapper query" },
          }),
        }),
      },
      availableToolNames: new Set(["web_search"]),
    });
    expect(repaired?.toolName).toBe("web_search");
    expect(JSON.parse(repaired!.input)).toEqual({
      queries: ["nested wrapper query"],
    });
  });
});

describe("declared wrapper shape", () => {
  test("unwraps a hallucinated toolName call even when tool_call is a declared bridge tool", () => {
    const available = new Set(["tool_call", "read", "web_search"]);
    const repaired = repairMalformedToolCall({
      toolCall: {
        type: "tool-call",
        toolCallId: "tc-bridge",
        toolName: "tool_call",
        input: JSON.stringify({
          toolName: "read",
          arguments: { file: "a.ts" },
        }),
      },
      availableToolNames: available,
    });
    expect(repaired?.toolName).toBe("read");
    expect(JSON.parse(repaired!.input)).toEqual({ file: "a.ts" });
  });

  test("leaves a valid bridge tool_call({ tool, arguments }) untouched", () => {
    const available = new Set(["tool_call", "read"]);
    const repaired = repairMalformedToolCall({
      toolCall: {
        type: "tool-call",
        toolCallId: "tc-bridge-ok",
        toolName: "tool_call",
        input: JSON.stringify({ tool: "read", arguments: { file: "a.ts" } }),
      },
      availableToolNames: available,
    });
    expect(repaired).toBeNull();
  });
});

describe("tool schema provider compatibility", () => {
  test("web_search input schema is a top-level object (no anyOf at root)", async () => {
    const { z } = await import("zod");
    const { searchInputSchema } = await import("./web-search");
    const json = z.toJSONSchema(searchInputSchema) as Record<string, unknown>;
    expect(json.type).toBe("object");
    expect(json.anyOf).toBeUndefined();
    expect(json.oneOf).toBeUndefined();
  });

  test("github_read clamps limit, resolves owner/repo from context, and errors without context", async () => {
    const { githubReadTool } = await import("./github-read");
    const exec = githubReadTool.execute!;
    const noCtx = await exec({ action: "get_pr", prNumber: 1 }, {
      experimental_context: undefined,
      messages: [],
      toolCallId: "t1",
    } as never);
    expect((noCtx as { ok: boolean }).ok).toBe(false);

    const urls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      urls.push(String(input));
      return new Response("[]", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    try {
      await exec({ action: "list_pr_files", prNumber: 7, limit: 500 }, {
        experimental_context: {
          github: { repoOwner: "acme", repoName: "widgets" },
        },
        messages: [],
        toolCallId: "t2",
      } as never);
      expect(urls[0]).toContain(
        "/repos/acme/widgets/pulls/7/files?per_page=40",
      );
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
