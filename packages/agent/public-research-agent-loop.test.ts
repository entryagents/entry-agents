import { afterEach, expect, mock, test } from "bun:test";
import type { ModelMessage } from "ai";
import { validatePublicWebUrl } from "./tools/web-fetch-safety";
import type { AgentSandboxContext, OpenAgentCallOptions } from "./open-agent";

const realSandbox = await import("@entry-agents/sandbox");
const connect = mock(async (): Promise<never> => {
  throw new Error("Unexpected workspace connection");
});
mock.module("@entry-agents/sandbox", () => ({
  ...realSandbox,
  connectSandbox: connect,
}));

const publicUrl = "https://93.184.216.34/source";
const pageMarker =
  "Fixture public source: Entry Agents is a cloud coding product.";
const fetchPublic = mock(
  async (url: string, options: { method: string; signal: AbortSignal }) => {
    expect(url).toBe(publicUrl);
    expect(options.method).toBe("GET");
    // Keep the actual URL guard; replace only the wire transport.
    return {
      parsed: await validatePublicWebUrl(url, options.signal),
      response: new Response(pageMarker + " ".repeat(bodyPadding), {
        headers: { "content-type": "text/plain" },
      }),
    };
  },
);
mock.module("./tools/public-web-read", () => ({
  fetchPinnedPublicRead: fetchPublic,
}));

const { openAgent } = await import("./open-agent");
const { MAX_BODY_LENGTH } = await import("./tools/fetch");
const originalFetch = globalThis.fetch;
const envKeys = [
  "PARALLEL_API_KEY",
  "WEB_SEARCH_POLICY",
  "WEB_SEARCH_MAX_COST_MICRO_USD",
  "SCALEDOWN_API_KEY",
] as const;
const originalEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
let bodyPadding = 0;
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of envKeys) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

const model = {
  id: "fixture/model",
  gatewayProtocols: ["openai-chat"],
  gatewayConfig: {
    baseURL: "https://fixture.invalid/v1",
    apiKey: "fixture-only",
  },
};

test("public research agent loop executes real embedded skill, search and fetch tools with zero workspace demand", async () => {
  process.env.PARALLEL_API_KEY = "fixture-search-only";
  process.env.WEB_SEARCH_POLICY = "parallel";
  process.env.WEB_SEARCH_MAX_COST_MICRO_USD = "1000";
  delete process.env.SCALEDOWN_API_KEY;
  const workspaceVariants: Array<AgentSandboxContext | undefined> = [
    undefined,
    {
      state: { type: "boxd", machineId: "fixture-retained", expiresAt: 1 },
      workingDirectory: "/fixture/stale",
    },
    {
      state: {
        type: "boxd",
        machineId: "fixture-live",
        expiresAt: Date.now() + 60_000,
      },
      workingDirectory: "/fixture/live",
      currentBranch: "main",
    },
  ];
  const prompts = [
    "find everything about Entry Agents",
    "Research Entry Agents and cite its public sources",
    "What is Entry Agents?",
    "Find everything about Entry Agents online",
  ];
  let scenarios = 0;
  for (const sandbox of workspaceVariants)
    for (const prompt of prompts) {
      connect.mockClear();
      fetchPublic.mockClear();
      bodyPadding = scenarios % 2 === 0 ? MAX_BODY_LENGTH + 1 : 0;
      const search = mock(async () =>
        Response.json({
          results: [
            {
              url: publicUrl,
              title: "Fixture public result",
              excerpts: ["Synthetic search evidence"],
            },
          ],
        }),
      );
      const beforeCommand = mock(async (): Promise<never> => {
        throw new Error("Unexpected workspace demand");
      });
      const command = mock(async (): Promise<never> => {
        throw new Error("Unexpected workspace command");
      });
      const refresh = mock(async (): Promise<never> => {
        throw new Error("Unexpected workspace refresh");
      });
      const recover = mock(async (): Promise<never> => {
        throw new Error("Unexpected workspace recovery or R2 restore");
      });
      const provision = mock(async (): Promise<never> => {
        throw new Error("Unexpected workspace provision or reservation");
      });
      const status = mock(async (): Promise<never> => {
        throw new Error("Unexpected workspace status");
      });
      const snapshot = mock(async (): Promise<never> => {
        throw new Error("Unexpected workspace snapshot");
      });
      const unknownRequests: string[] = [];
      const turns = [
        { name: "skill", args: { skill: "deep-research", useBuiltin: true } },
        { name: "web_search", args: { query: "Entry Agents cloud coding" } },
        {
          name: "web_fetch",
          args: { url: publicUrl, method: "GET", sandboxFree: true },
        },
      ];
      let providerCalls = 0;
      globalThis.fetch = Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const url = String(input);
          if (url === "https://api.parallel.ai/v1/search") {
            expect(init?.method).toBe("POST");
            expect(JSON.parse(String(init?.body)).search_queries).toEqual([
              "Entry Agents cloud coding",
            ]);
            return search();
          }
          if (url !== "https://fixture.invalid/v1/chat/completions") {
            unknownRequests.push(url);
            throw new Error("Unexpected outbound request");
          }
          const body = JSON.parse(String(init?.body));
          const step = providerCalls++;
          if (step > 0)
            expect(
              body.messages.some((m: { role: string }) => m.role === "tool"),
            ).toBe(true);
          const call = turns[step];
          if (call)
            expect(
              body.tools.some(
                (t: { function: { name: string } }) =>
                  t.function.name === call.name,
              ),
            ).toBe(true);
          return Response.json({
            id: "fixture-completion-" + step,
            model: "fixture/model",
            created: 1,
            object: "chat.completion",
            choices: [
              {
                index: 0,
                message: call
                  ? {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "fixture-call-" + step,
                          type: "function",
                          function: {
                            name: call.name,
                            arguments: JSON.stringify(call.args),
                          },
                        },
                      ],
                    }
                  : { role: "assistant", content: "Fixture researched answer" },
                finish_reason: call ? "tool_calls" : "stop",
              },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
          });
        },
        { preconnect: () => {} },
      );

      const options: OpenAgentCallOptions = {
        model,
        permissionMode: "fullAccess",
        ...(sandbox ? { sandbox } : {}),
        sandboxLifecycleHooks: {
          beforeCommand,
          onCommandStart: command,
          onCommandEnd: command,
          refreshSandboxState: refresh,
          onSandboxRecovered: recover,
        },
        sandboxControl: {
          status,
          provision,
          reconnect: provision,
          snapshot,
          delete: provision,
        },
      };
      // The production agent has stopWhen=stepCountIs(1). Replay each actual SDK
      // response into the next call as the workflow does; do not fake tool results.
      const messages: ModelMessage[] = [{ role: "user", content: prompt }];
      for (const step of [0, 1, 2, 3]) {
        const result = await openAgent.generate({ messages, options });
        if (step < 3) {
          expect(result.finishReason).toBe("tool-calls");
          expect(result.toolResults).toHaveLength(1);
          const output = result.toolResults[0]?.output;
          expect(output).toMatchObject({ success: true });
          if (step === 0) {
            expect(JSON.stringify(output)).toContain("Deep Research");
            expect(output).not.toHaveProperty("skillPath");
          } else if (step === 1) {
            expect(output).toMatchObject({ results: [{ url: publicUrl }] });
          } else {
            expect(output).toMatchObject({
              status: 200,
              truncated: bodyPadding > 0,
            });
            expect(JSON.stringify(output)).toContain(pageMarker);
            expect(output).not.toHaveProperty("savedTo");
          }
        } else {
          expect(result.finishReason).toBe("stop");
          expect(result.text).toBe("Fixture researched answer");
        }
        messages.push(...result.response.messages);
      }
      expect(providerCalls).toBe(4);
      expect(search).toHaveBeenCalledTimes(1);
      expect(fetchPublic).toHaveBeenCalledTimes(1);
      expect(unknownRequests).toEqual([]);
      for (const operation of [
        beforeCommand,
        command,
        refresh,
        recover,
        provision,
        status,
        snapshot,
        connect,
      ])
        expect(operation).not.toHaveBeenCalled();
      scenarios++;
    }
  expect(scenarios).toBe(12);
});
