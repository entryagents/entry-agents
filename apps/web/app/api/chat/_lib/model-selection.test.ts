import { beforeEach, describe, expect, mock, test } from "bun:test";

mock.module("server-only", () => ({}));
const defaultModels = [
  { id: "anthropic/claude-sonnet-4.6", isDefault: true },
  { id: "openai/gpt-5", supportsReasoningEffort: false },
  { id: "deepseek-v4-pro", supportsReasoningEffort: true },
];
const fetchModels = mock(async () => defaultModels);
const getEnabled = mock(async () => new Set(defaultModels.map((m) => m.id)));
mock.module("@/lib/models-with-context", () => ({
  fetchAvailableLanguageModels: fetchModels,
}));
mock.module("@/lib/db/model-overrides", () => ({
  getEnabledModelIdSet: getEnabled,
}));

beforeEach(() => {
  fetchModels.mockReset();
  fetchModels.mockImplementation(async () => defaultModels);
  getEnabled.mockReset();
  getEnabled.mockImplementation(
    async () => new Set(defaultModels.map((m) => m.id)),
  );
});

const { resolveChatModelSelection, resolveExactChatModelSelection } =
  await import("./model-selection");

describe("resolveChatModelSelection", () => {
  test("uses live conifer protocol instead of Claude model-name heuristic", async () => {
    (fetchModels as unknown as ReturnType<typeof mock>).mockImplementation(
      async () => [
        {
          id: "claude-opus-5-5",
          protocols: ["openai-chat"],
          owned_by: "conifer",
          supportsReasoningEffort: true,
        },
      ],
    );
    getEnabled.mockImplementation(async () => new Set(["claude-opus-5-5"]));
    const selection = await resolveChatModelSelection({
      selectedModelId: "claude-opus-5-5",
      reasoningEffort: "high",
      missingModelLabel: "Selected model",
    });
    expect(selection).toEqual({
      id: "claude-opus-5-5",
      gatewayProtocols: ["openai-chat"],
      gatewayOwnedBy: "conifer",
      providerOptionsOverrides: { openai: { reasoningEffort: "high" } },
    });
  });

  test("returns direct model ids unchanged when the model isn't reasoning-capable", async () => {
    const selection = await resolveChatModelSelection({
      selectedModelId: "openai/gpt-5",
      reasoningEffort: null,
      missingModelLabel: "Selected model",
    });

    expect(selection).toEqual({
      id: "openai/gpt-5",
    });
  });

  test("attaches reasoning provider options for a reasoning-capable model", async () => {
    const selection = await resolveChatModelSelection({
      selectedModelId: "deepseek-v4-pro",
      reasoningEffort: "high",
      missingModelLabel: "Selected model",
    });

    expect(selection).toEqual({
      id: "deepseek-v4-pro",
      providerOptionsOverrides: {
        openai: {
          reasoningEffort: "high",
          store: false,
        },
      },
    });
  });

  test("ignores reasoning effort for models that don't support it", async () => {
    const selection = await resolveChatModelSelection({
      selectedModelId: "openai/gpt-5",
      reasoningEffort: "high",
      missingModelLabel: "Selected model",
    });

    expect(selection).toEqual({
      id: "openai/gpt-5",
    });
  });

  test("self-heals to the latest live gateway model when the requested model is hard-blocked", async () => {
    const { fetchAvailableLanguageModels } =
      await import("@/lib/models-with-context");
    (
      fetchAvailableLanguageModels as unknown as ReturnType<typeof mock>
    ).mockImplementationOnce(async () => [
      { id: "older-model", created: 1700000000 },
      { id: "openai/gpt-5", created: 1800000000 },
    ]);

    const selection = await resolveChatModelSelection({
      selectedModelId: "kimi-k3",
      reasoningEffort: null,
      missingModelLabel: "Selected model",
    });

    expect(selection).toEqual({
      id: "openai/gpt-5",
    });
  });

  test("resolves to the latest live gateway model when no model id is provided", async () => {
    const selection = await resolveChatModelSelection({
      selectedModelId: null,
      reasoningEffort: null,
      missingModelLabel: "Selected model",
    });

    expect(selection).toEqual({
      id: "anthropic/claude-sonnet-4.6",
    });
  });

  test("self-heals to live gateway model for an admin-disabled model from DB override table", async () => {
    getEnabled.mockImplementationOnce(async () => new Set(["openai/gpt-5"]));

    const { fetchAvailableLanguageModels } =
      await import("@/lib/models-with-context");
    (
      fetchAvailableLanguageModels as unknown as ReturnType<typeof mock>
    ).mockImplementationOnce(async () => [{ id: "openai/gpt-5" }]);

    const selection = await resolveChatModelSelection({
      selectedModelId: "deepseek-v4-pro",
      reasoningEffort: null,
      missingModelLabel: "Selected model",
    });

    expect(selection).toEqual({
      id: "openai/gpt-5",
    });
  });

  test("throws a clear error when model is disabled and no live models are reachable", async () => {
    const { fetchAvailableLanguageModels } =
      await import("@/lib/models-with-context");
    (
      fetchAvailableLanguageModels as unknown as ReturnType<typeof mock>
    ).mockImplementationOnce(async () => []);

    await expect(
      resolveChatModelSelection({
        selectedModelId: "kimi-k3",
        reasoningEffort: null,
        missingModelLabel: "Selected model",
      }),
    ).rejects.toThrow(/no AI models are reachable right now/);
  });
});

describe("resolveExactChatModelSelection", () => {
  test("preserves the concrete model even when another is default", async () => {
    expect(
      await resolveExactChatModelSelection({
        modelId: "deepseek-v4-pro",
        reasoningEffort: "high",
      }),
    ).toEqual({
      id: "deepseek-v4-pro",
      providerOptionsOverrides: {
        openai: { reasoningEffort: "high", store: false },
      },
    });
  });

  test("a disabled, missing or ambiguous pin cannot fall back", async () => {
    getEnabled.mockImplementationOnce(async () => new Set(["openai/gpt-5"]));
    expect(
      await resolveExactChatModelSelection({ modelId: "deepseek-v4-pro" }),
    ).toBeNull();
    fetchModels.mockImplementationOnce(async () => [defaultModels[0]]);
    expect(
      await resolveExactChatModelSelection({ modelId: "deepseek-v4-pro" }),
    ).toBeNull();
    fetchModels.mockImplementationOnce(async () => [
      defaultModels[2],
      defaultModels[2],
    ]);
    expect(
      await resolveExactChatModelSelection({ modelId: "deepseek-v4-pro" }),
    ).toBeNull();
  });
});
