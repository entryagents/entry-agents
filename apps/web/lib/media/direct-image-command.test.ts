import { expect, test } from "bun:test";
import { prepareDirectImageCommand } from "./direct-image-command";
import type { UserImageModelSettings } from "./image-user-access";
const model = {
  id: "image-a",
  name: "A",
  provider: "fixture",
  costMicros: 19920,
  sizes: ["1536x1024"],
  defaultSize: "1536x1024",
};
const scope = {
  userId: "owner",
  sessionId: "session",
  chatId: "chat",
  messageId: "message",
};
const settings: UserImageModelSettings = {
  tier: "builder",
  configured: true,
  eligibleModels: [model],
  defaultModelId: model.id,
  preferredModelId: null,
  resolvedModelId: model.id,
  selection: "default",
  reason: null,
  runtimeEnabled: true,
  catalogAvailable: true,
};
const command = {
  kind: "image.generate",
  commandId: "command-fixture-12345",
  modelId: model.id,
  size: "1536x1024",
  prompt: "Synthetic image prompt",
  quotedCostMicros: 19920,
};
test("paused direct mode cannot authorize a single effect", () => {
  expect(
    prepareDirectImageCommand(scope, command, {
      ...settings,
      runtimeEnabled: false,
    }),
  ).toEqual({ allowed: false, reason: "paused" });
});
test("explicit model, size and exact quote; never automatic paid substitution", () => {
  expect(
    prepareDirectImageCommand(
      scope,
      { ...command, modelId: "removed" },
      settings,
    ),
  ).toEqual({ allowed: false, reason: "unavailable" });
  expect(
    prepareDirectImageCommand(
      scope,
      { ...command, size: "1024x1024" },
      settings,
    ),
  ).toEqual({ allowed: false, reason: "size-unavailable" });
  expect(
    prepareDirectImageCommand(
      scope,
      { ...command, quotedCostMicros: 19900 },
      settings,
    ),
  ).toEqual({ allowed: false, reason: "quote-changed" });
  expect(
    prepareDirectImageCommand(
      scope,
      { ...command, userId: "foreign" },
      settings,
    ),
  ).toEqual({ allowed: false, reason: "invalid-command" });
});
test("stable operation scope plus immutable fingerprint, no text inference or sandbox", () => {
  const first = prepareDirectImageCommand(scope, command, settings);
  expect(first).toMatchObject({
    allowed: true,
    effect: "direct-image",
    noTextInference: true,
    noSandbox: true,
    requires: [
      "durable-command",
      "plan-admission",
      "owner-hold",
      "verified-artifact",
      "delivery-recovery",
    ],
  });
  const replay = prepareDirectImageCommand(scope, command, settings);
  expect(replay).toEqual(first);
  const changed = prepareDirectImageCommand(
    scope,
    { ...command, prompt: "Different prompt" },
    settings,
  );
  const foreign = prepareDirectImageCommand(
    { ...scope, userId: "other" },
    command,
    settings,
  );
  if (first.allowed && changed.allowed && foreign.allowed) {
    expect(changed.operationId).toBe(first.operationId);
    expect(changed.fingerprint).not.toBe(first.fingerprint);
    expect(foreign.operationId).not.toBe(first.operationId);
  } else throw new Error("Unexpected test refusal");
});

test("matrix direct command requires exact same chosen model, tuple and version without paid fallback", () => {
  const other = { ...model, id: "image-b" };
  const matrix = {
    ...model,
    quality: "low",
    tariffs: [
      { size: "1536x1024", quality: "low", costMicros: 19920 },
      { size: "1536x1024", quality: "high", costMicros: 107000 },
    ],
    quoteVersion: "b".repeat(64),
  };
  const active = {
    ...settings,
    eligibleModels: [matrix, other],
    preferredModelId: model.id,
    resolvedModelId: model.id,
    selection: "selected" as const,
  };
  const high = {
    ...command,
    quality: "high",
    quoteVersion: matrix.quoteVersion,
    quotedCostMicros: 107000,
  };
  expect(prepareDirectImageCommand(scope, high, active)).toMatchObject({
    allowed: true,
  });
  expect(
    prepareDirectImageCommand(
      scope,
      { ...high, quoteVersion: "a".repeat(64) },
      active,
    ),
  ).toEqual({ allowed: false, reason: "quote-changed" });
  expect(
    prepareDirectImageCommand(scope, { ...high, modelId: "image-b" }, active),
  ).toEqual({ allowed: false, reason: "unavailable" });
  expect(
    prepareDirectImageCommand(
      scope,
      { ...high, quality: "unsupported" },
      active,
    ),
  ).toEqual({ allowed: false, reason: "invalid-command" });
  expect(
    prepareDirectImageCommand(scope, { ...high, quality: "medium" }, active),
  ).toEqual({ allowed: false, reason: "size-unavailable" });
  expect(
    prepareDirectImageCommand(
      scope,
      { ...high, quotedCostMicros: 19920 },
      active,
    ),
  ).toEqual({ allowed: false, reason: "quote-changed" });
});
