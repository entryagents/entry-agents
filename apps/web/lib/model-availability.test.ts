import { describe, expect, mock, test } from "bun:test";

mock.module("server-only", () => ({}));

const enabledSpy = mock(async () => new Set<string>());
mock.module("@/lib/db/model-overrides", () => ({
  getDisabledModelIdSet: mock(async () => new Set<string>()),
  getEnabledModelIdSet: enabledSpy,
}));

const { filterDisabledModels, isModelDisabled, isModelHardBlocked } =
  await import("./model-availability");

describe("model availability", () => {
  test("disables OpenAI GPT pro models (hard block, code-level)", () => {
    expect(isModelHardBlocked("openai/gpt-5.4-pro")).toBe(true);
    expect(isModelHardBlocked("openai/gpt-5.5-pro")).toBe(true);
    expect(isModelHardBlocked("openai/gpt-5.5-pro-preview")).toBe(false);
    expect(isModelHardBlocked("openai/gpt-5.5")).toBe(false);
    expect(isModelHardBlocked("openai/o1-pro")).toBe(false);
  });

  test("isModelDisabled matches the hard block without touching the DB", async () => {
    enabledSpy.mockClear();
    expect(await isModelDisabled("openai/gpt-5.4-pro")).toBe(true);
    expect(enabledSpy).not.toHaveBeenCalled();
  });

  test("models are disabled by default unless explicitly enabled by admin", async () => {
    enabledSpy.mockImplementationOnce(async () => new Set(["openai/gpt-5.5"]));
    expect(await isModelDisabled("openai/gpt-5.5")).toBe(false);
    enabledSpy.mockImplementationOnce(async () => new Set(["openai/gpt-5.5"]));
    expect(await isModelDisabled("mimo-v2-pro")).toBe(true);
  });

  test("filters out all unenabled models and hard-blocked models", async () => {
    enabledSpy.mockImplementationOnce(
      async () =>
        new Set([
          "openai/gpt-5.5",
          "openai/gpt-5.5-pro",
          "anthropic/claude-opus-4.6",
        ]),
    );
    const models = [
      { id: "openai/gpt-5.5", name: "GPT 5.5" },
      { id: "openai/gpt-5.5-pro", name: "GPT 5.5 Pro" },
      { id: "anthropic/claude-opus-4.6", name: "Claude Opus 4.6" },
      { id: "unenabled-gateway-model", name: "Unenabled" },
    ];

    expect(await filterDisabledModels(models)).toEqual([
      { id: "openai/gpt-5.5", name: "GPT 5.5" },
      { id: "anthropic/claude-opus-4.6", name: "Claude Opus 4.6" },
    ]);
  });

  test("returns empty when admin has not enabled any models yet", async () => {
    enabledSpy.mockImplementationOnce(async () => new Set<string>());
    const models = [
      { id: "openai/gpt-5.5", name: "GPT 5.5" },
      { id: "anthropic/claude-opus-4.6", name: "Claude Opus 4.6" },
    ];

    expect(await filterDisabledModels(models)).toEqual([]);
  });

  // resolveAvailableModelId (silent-substitution helper) was removed
  // 2026-08-17 -- disabled-model handling now lives entirely in
  // resolveChatModelSelection, which throws a clear error instead of
  // silently swapping in a different model. See that file's tests.
});
