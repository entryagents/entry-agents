import { describe, expect, test } from "bun:test";
import { tool, ToolLoopAgent, type ModelMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import {
  buildPreparedContextFingerprint,
  selectPreparedContinuation,
} from "./context-identity";

function fixture() {
  return {
    gatewayBaseUrl: "https://gateway.entry-agents.dev/v1",
    routeIdentity: "route-a@revision-1",
    deploymentRevision: "entry-build-1",
    modelId: "deepseek-v4.1-flash",
    provider: "openai.chat",
    providerOptions: { openai: { reasoningEffort: "high" } },
    system: [{ role: "system", content: "Continue the current task." }],
    modelSpecificationVersion: "v3",
    samplingOptions: { temperature: 0.2 },
    policyOptions: { permissionMode: "ask" },
    tools: {
      bash: tool({
        description: "Execute a shell command.",
        inputSchema: z.object({ command: z.string() }),
      }),
    },
    maxOutputTokens: 4096,
  };
}

describe("prepared context identity guard", () => {
  test("matching actual preparation yields identical fingerprints and exact candidate", async () => {
    const fingerprint = await buildPreparedContextFingerprint(fixture());
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(await buildPreparedContextFingerprint(fixture())).toBe(fingerprint);
    const messages: ModelMessage[] = [{ role: "user", content: "continue" }];
    let adopted = false;
    expect(
      selectPreparedContinuation(
        {
          expectedFingerprint: fingerprint,
          candidateMessages: messages,
          onPrepared: ({ usedCandidate }) => {
            adopted = usedCandidate;
          },
        },
        fingerprint,
      ),
    ).toBe(messages);
    expect(adopted).toBe(true);
  });

  test("actual route, endpoint, model, protocol, reasoning, system, tool and budget changes reject", async () => {
    const previous = await buildPreparedContextFingerprint(fixture());
    const changes = [
      { ...fixture(), routeIdentity: "route-b@revision-2" },
      { ...fixture(), deploymentRevision: "entry-build-2" },
      { ...fixture(), gatewayBaseUrl: "https://gateway.example.com/v1" },
      { ...fixture(), modelId: "deepseek-pro" },
      { ...fixture(), provider: "anthropic.messages" },
      { ...fixture(), providerOptions: { openai: { reasoningEffort: "low" } } },
      { ...fixture(), system: [{ role: "system", content: "Changed scope." }] },
      {
        ...fixture(),
        tools: {
          bash: tool({
            description: "New description.",
            inputSchema: z.object({ command: z.string() }),
          }),
        },
      },
      {
        ...fixture(),
        tools: {
          bash: tool({
            description: "Execute a shell command.",
            inputSchema: z.object({ command: z.string(), timeout: z.number() }),
          }),
        },
      },
      { ...fixture(), maxOutputTokens: 2048 },
      { ...fixture(), modelSpecificationVersion: "v4" },
      { ...fixture(), samplingOptions: { temperature: 0.8 } },
      { ...fixture(), policyOptions: { permissionMode: "fullAccess" } },
    ];
    for (const change of changes) {
      const next = await buildPreparedContextFingerprint(change);
      expect(next).toMatch(/^[a-f0-9]{64}$/);
      expect(next).not.toBe(previous);
      expect(
        selectPreparedContinuation(
          {
            expectedFingerprint: previous,
            candidateMessages: [{ role: "user", content: "continue" }],
            onPrepared: ({ usedCandidate }) =>
              expect(usedCandidate).toBe(false),
          },
          next,
        ),
      ).toBeUndefined();
    }
  });

  test("unknown route, provider, credential URL and provider option secret fail closed", async () => {
    for (const change of [
      { ...fixture(), routeIdentity: undefined },
      { ...fixture(), deploymentRevision: undefined },
      { ...fixture(), provider: undefined },
      {
        ...fixture(),
        gatewayBaseUrl: "https://user:secret@gateway.example.com/v1",
      },
      {
        ...fixture(),
        gatewayBaseUrl: "https://gateway.example.com/v1?token=secret",
      },
      {
        ...fixture(),
        providerOptions: { openai: { apiKey: "not-a-real-key" } },
      },
    ]) {
      expect(await buildPreparedContextFingerprint(change)).toBeUndefined();
    }
    expect(
      selectPreparedContinuation(
        {
          expectedFingerprint: undefined,
          candidateMessages: [{ role: "user", content: "continue" }],
          onPrepared: ({ usedCandidate }) => expect(usedCandidate).toBe(false),
        },
        undefined,
      ),
    ).toBeUndefined();
  });
});

test("version-matched AI SDK mock sees only accepted candidate or reconstructed fallback", async () => {
  const candidate: ModelMessage[] = [
    { role: "user", content: "candidate context" },
  ];
  const fallback: ModelMessage[] = [
    { role: "user", content: "reconstructed context" },
  ];
  const previous = await buildPreparedContextFingerprint(fixture());
  for (const identity of [
    fixture(),
    { ...fixture(), routeIdentity: "incompatible" },
  ]) {
    const expectedCandidate =
      identity.routeIdentity === fixture().routeIdentity;
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [{ type: "text", text: "mock response" }],
        finishReason: { unified: "stop", raw: undefined },
        usage: {
          inputTokens: {
            total: 10,
            noCache: 10,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 20, text: 20, reasoning: undefined },
        },
        warnings: [],
      }),
    });
    const agent = new ToolLoopAgent({
      model,
      prepareCall: async (settings) => {
        const selected = selectPreparedContinuation(
          {
            expectedFingerprint: previous,
            candidateMessages: candidate,
            onPrepared: ({ usedCandidate }) =>
              expect(usedCandidate).toBe(expectedCandidate),
          },
          await buildPreparedContextFingerprint(identity),
        );
        return { ...settings, ...(selected ? { messages: selected } : {}) };
      },
    });
    await agent.generate({ messages: fallback });
    const prompt = JSON.stringify(model.doGenerateCalls[0]?.prompt);
    expect(prompt).toContain(
      expectedCandidate ? "candidate context" : "reconstructed context",
    );
    expect(prompt).not.toContain(
      expectedCandidate ? "reconstructed context" : "candidate context",
    );
  }
});
