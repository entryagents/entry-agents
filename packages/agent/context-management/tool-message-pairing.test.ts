import { describe, expect, test } from "bun:test";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, type ModelMessage } from "ai";
import {
  isOpenAICompatibleToolHistory,
  normalizeToolMessagePairs,
} from "./tool-message-pairing";

const call = (
  toolCallId: string,
  toolName = "read",
  providerExecuted = false,
) => ({
  type: "tool-call" as const,
  toolCallId,
  toolName,
  input: {},
  ...(providerExecuted ? { providerExecuted } : {}),
});
const result = (toolCallId: string, toolName = "read") => ({
  type: "tool-result" as const,
  toolCallId,
  toolName,
  output: { type: "text" as const, value: "done" },
});
const assistant = (
  ...content: Array<
    | ReturnType<typeof call>
    | ReturnType<typeof result>
    | { type: "text"; text: string }
    | { type: "tool-approval-request"; approvalId: string; toolCallId: string }
  >
): ModelMessage => ({ role: "assistant", content });
const tool = (
  ...content: Array<
    | ReturnType<typeof result>
    | { type: "tool-approval-response"; approvalId: string; approved: boolean }
  >
): ModelMessage => ({ role: "tool", content });
const user: ModelMessage = { role: "user", content: "Continue" };
const broken: ModelMessage[] = [
  user,
  assistant(call("a"), call("b")),
  tool(result("b")),
  { role: "assistant", content: "A later assistant ended the call block." },
  tool(result("a")),
];

describe("normalizeToolMessagePairs", () => {
  test("retains exact healthy parallel history and metadata without mutation", () => {
    const history = [
      user,
      assistant(call("a"), call("b")),
      tool(result("b")),
      tool(result("a")),
      user,
    ];
    expect(normalizeToolMessagePairs(history)).toBe(history);
  });

  test("late/cross-turn results do not satisfy an earlier parallel call", () => {
    expect(normalizeToolMessagePairs(broken)).toEqual([
      user,
      assistant(call("b")),
      tool(result("b")),
      broken[3]!,
    ]);
    expect(broken[1]).toEqual(assistant(call("a"), call("b")));
  });

  test("drops duplicate and wrong-name results, ambiguous duplicate calls, and orphan results", () => {
    const history = [
      tool(result("future")),
      assistant(
        call("future"),
        call("wrong"),
        call("ambiguous"),
        call("ambiguous"),
      ),
      tool(
        result("future"),
        result("future"),
        result("wrong", "write"),
        result("ambiguous"),
        result("unknown"),
      ),
      user,
    ];
    expect(normalizeToolMessagePairs(history)).toEqual([
      assistant(call("future")),
      tool(result("future")),
      user,
    ]);
  });

  test("native provider tool result survives native route but not incompatible OpenAI route", () => {
    const history = [
      user,
      assistant(call("native", "search", true), result("native", "search"), {
        type: "text",
        text: "Context",
      }),
    ];
    expect(normalizeToolMessagePairs(history)).toBe(history);
    expect(
      normalizeToolMessagePairs(history, { openAICompatible: true }),
    ).toEqual([user, assistant({ type: "text", text: "Context" })]);
  });

  test("last SDK-consumable approval survives while stale or unanswered approval cannot execute", () => {
    const a = assistant(call("a"), {
      type: "tool-approval-request",
      approvalId: "approve-a",
      toolCallId: "a",
    });
    const t = tool({
      type: "tool-approval-response",
      approvalId: "approve-a",
      approved: true,
    });
    const pending = [user, a, t];
    expect(normalizeToolMessagePairs(pending)).toBe(pending);
    expect(normalizeToolMessagePairs([...pending, user])).toEqual([user, user]);
    expect(normalizeToolMessagePairs([user, a])).toEqual([user]);
    expect(
      normalizeToolMessagePairs(pending, { allowTrailingApprovals: false }),
    ).toEqual([user]);
    const completed = [
      user,
      a,
      tool(
        {
          type: "tool-approval-response",
          approvalId: "approve-a",
          approved: true,
        },
        result("a"),
      ),
      user,
    ];
    expect(normalizeToolMessagePairs(completed)).toBe(completed);
  });

  test("never revives an approval for a result in an earlier tool message or duplicate pending approvals", () => {
    const pendingCall = assistant(call("a"), {
      type: "tool-approval-request",
      approvalId: "approve-a",
      toolCallId: "a",
    });
    const approval = {
      type: "tool-approval-response" as const,
      approvalId: "approve-a",
      approved: true,
    };
    expect(
      normalizeToolMessagePairs([
        user,
        pendingCall,
        tool(result("a")),
        tool(approval),
      ]),
    ).toEqual([user, pendingCall, tool(result("a"))]);
    expect(
      normalizeToolMessagePairs([
        user,
        pendingCall,
        tool(result("a")),
        tool(result("a"), approval),
      ]),
    ).toEqual([user, pendingCall, tool(result("a"))]);
    expect(
      normalizeToolMessagePairs([user, pendingCall, tool(approval, approval)]),
    ).toEqual([user]);
  });

  test("real Chat Completions adapter sends only valid adjacent pairs to mocked MiniMax gateway", async () => {
    let requests = 0;
    let rejected = 0;
    const model = createOpenAICompatible({
      name: "openai",
      apiKey: "never-real",
      baseURL: "https://offline.invalid/v1",
      fetch: Object.assign(
        async (
          _url: Parameters<typeof fetch>[0],
          init?: Parameters<typeof fetch>[1],
        ) => {
          requests++;
          const body = JSON.parse(String(init?.body)) as {
            messages: Array<{
              role: string;
              tool_calls?: Array<{ id: string }>;
              tool_call_id?: string;
            }>;
          };
          let pending = new Set<string>();
          let valid = true;
          for (const message of body.messages) {
            if (message.role === "tool") {
              if (
                !message.tool_call_id ||
                !pending.delete(message.tool_call_id)
              )
                valid = false;
            } else {
              if (pending.size) valid = false;
              pending = new Set(message.tool_calls?.map((c) => c.id));
            }
          }
          if (pending.size) valid = false;
          if (!valid) {
            rejected++;
            return Response.json(
              {
                error: {
                  message:
                    "Missing matching tool message for parallel tool call",
                  type: "invalid_request_error",
                },
              },
              { status: 400 },
            );
          }
          return Response.json({
            id: "mock",
            object: "chat.completion",
            created: 0,
            model: "minimax-m3.1-flash",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "ok" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 8, completion_tokens: 1, total_tokens: 9 },
          });
        },
        { preconnect: () => {} },
      ),
    }).chatModel("minimax-m3.1-flash");
    expect(isOpenAICompatibleToolHistory(model)).toBe(true);
    // The SDK's global validation accepts these separated call/result IDs;
    // the actual strict wire validator rejects them.
    await expect(
      generateText({ model, messages: broken, maxRetries: 0 }),
    ).rejects.toThrow(/Missing matching tool message/);
    expect(rejected).toBe(1);
    const repaired = normalizeToolMessagePairs(broken, {
      openAICompatible: true,
    });
    expect(
      (await generateText({ model, messages: repaired, maxRetries: 0 })).text,
    ).toBe("ok");
    expect(requests).toBe(2);
    expect(rejected).toBe(1);
  });
});
