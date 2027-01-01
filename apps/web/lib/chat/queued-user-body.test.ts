import { expect, test } from "bun:test";
import type { WebAgentUIMessage } from "@/app/types";
import {
  existingQueuedUserBodyMatches,
  prepareQueuedUserBody,
  queuedUserBodyMetadata,
} from "./queued-user-body";
import {
  prepareUserIngressBody,
  userIngressBodyMetadata,
} from "./user-ingress-body";

const scope = { userId: "owner", sessionId: "session", chatId: "chat" };
const message = (text: string): WebAgentUIMessage => ({
  id: "same-id",
  role: "user",
  parts: [{ type: "text", text }],
});
function row(prepared: ReturnType<typeof prepareQueuedUserBody>) {
  return {
    id: prepared.body.id,
    role: "user",
    parts: prepared.body.sanitized,
    metadata: queuedUserBodyMetadata(prepared),
  };
}

test("a queue body receipt binds owner/session/chat, exact parts and model controls", () => {
  const original = prepareQueuedUserBody(scope, message("build"), "m1", "low");
  const persisted = row(original);
  expect(existingQueuedUserBodyMatches(persisted, original)).toBe(true);
  for (const altered of [
    prepareQueuedUserBody(
      { ...scope, userId: "other" },
      message("build"),
      "m1",
      "low",
    ),
    prepareQueuedUserBody(
      { ...scope, sessionId: "other" },
      message("build"),
      "m1",
      "low",
    ),
    prepareQueuedUserBody(
      { ...scope, chatId: "other" },
      message("build"),
      "m1",
      "low",
    ),
    prepareQueuedUserBody(scope, message("/plan build"), "m1", "low"),
    prepareQueuedUserBody(scope, message("build"), "m2", "low"),
    prepareQueuedUserBody(scope, message("build"), "m1", "high"),
    prepareQueuedUserBody(scope, message("build"), null, null),
  ])
    expect(existingQueuedUserBodyMatches(persisted, altered)).toBe(false);
  expect(
    existingQueuedUserBodyMatches(
      { ...persisted, parts: message("changed") },
      original,
    ),
  ).toBe(false);
  expect(
    existingQueuedUserBodyMatches(
      { ...persisted, metadata: { queuedUserBodyV1: null } },
      original,
    ),
  ).toBe(false);
});

test("legacy lossless match is not a new receipt; known direct origin is not queue origin", () => {
  const m = message("legacy");
  const prepared = prepareQueuedUserBody(scope, m, null, null);
  const persisted = row(prepared);
  expect(
    existingQueuedUserBodyMatches(
      { ...persisted, metadata: undefined },
      prepared,
    ),
  ).toBe(true);
  expect(
    existingQueuedUserBodyMatches(
      {
        ...persisted,
        metadata: userIngressBodyMetadata(prepareUserIngressBody(m)),
      },
      prepared,
    ),
  ).toBe(false);
  expect(
    existingQueuedUserBodyMatches(
      {
        ...persisted,
        role: "assistant",
      },
      prepared,
    ),
  ).toBe(false);
});

test("lossy media placeholders cannot certify different raw content or legacy origin", () => {
  const media = (data: string): WebAgentUIMessage => ({
    ...message("check attachment"),
    parts: [
      ...message("check attachment").parts,
      { type: "file", data } as never,
    ],
  });
  const a = prepareQueuedUserBody(scope, media("A".repeat(600)), "m", null);
  const b = prepareQueuedUserBody(scope, media("B".repeat(600)), "m", null);
  expect(a.body.lossless).toBe(false);
  expect(a.body.sanitized).toEqual(b.body.sanitized);
  expect(existingQueuedUserBodyMatches(row(a), a)).toBe(true);
  expect(existingQueuedUserBodyMatches(row(a), b)).toBe(false);
  expect(
    existingQueuedUserBodyMatches({ ...row(a), metadata: undefined }, a),
  ).toBe(false);
});
