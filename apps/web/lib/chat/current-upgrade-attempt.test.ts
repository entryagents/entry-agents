import { describe, expect, test } from "bun:test";
import {
  findCurrentAttemptEntitlement,
  type CurrentUpgradeAttempt,
} from "./current-upgrade-attempt";
import { getAutomaticUpgradeCode } from "@/app/sessions/[sessionId]/chats/[chatId]/hooks/use-upgrade-limit-modal";

const attempted: CurrentUpgradeAttempt = {
  chatId: "chat-a",
  userMessageId: "new-user",
  existingAssistantIds: new Set(["old-assistant"]),
};
const old = [
  { id: "old-user", role: "user" },
  {
    id: "old-assistant",
    role: "assistant",
    metadata: { turnErrorCode: "PLAN_BALANCE_EXHAUSTED" },
  },
];
const current = { id: "new-user", role: "user" };
const error = {
  id: "new-assistant",
  role: "assistant",
  metadata: {
    turnErrorCode: "PLAN_WINDOW_LIMIT_REACHED",
    turnError: "Usage window reached.",
  },
};

describe("current typed entitlement offers", () => {
  test("never derives upgrade from historical, remounted, other-chat, or superseded turns", () => {
    expect(findCurrentAttemptEntitlement(null, "chat-a", old)).toBeNull();
    expect(findCurrentAttemptEntitlement(attempted, "chat-a", old)).toBeNull();
    expect(
      findCurrentAttemptEntitlement(attempted, "chat-b", [
        ...old,
        current,
        error,
      ]),
    ).toBeNull();
    expect(
      findCurrentAttemptEntitlement(attempted, "chat-a", [
        ...old,
        current,
        error,
        { id: "newer-user", role: "user" },
      ]),
    ).toBeNull();
    expect(
      findCurrentAttemptEntitlement(attempted, "chat-a", [current, old[1]!]),
    ).toBeNull();
  });

  test("the exact attempted assistant supplies authoritative code, not text", () => {
    expect(
      findCurrentAttemptEntitlement(attempted, "chat-a", [
        ...old,
        current,
        error,
      ]),
    ).toEqual({
      assistantId: "new-assistant",
      code: "PLAN_WINDOW_LIMIT_REACHED",
      detail: "Usage window reached.",
    });
    expect(
      findCurrentAttemptEntitlement(attempted, "chat-a", [
        current,
        {
          id: "new-assistant",
          role: "assistant",
          metadata: { turnError: "PLAN_BALANCE_EXHAUSTED" },
        },
      ]),
    ).toBeNull();
    expect(getAutomaticUpgradeCode("MODEL_PLAN_REQUIRED")).toBe(
      "MODEL_PLAN_REQUIRED",
    );
    expect(
      getAutomaticUpgradeCode("FREE_TIER_TEMPORARILY_DISABLED"),
    ).toBeNull();
    expect(getAutomaticUpgradeCode("SANDBOX_CAPACITY_UNAVAILABLE")).toBeNull();
    expect(getAutomaticUpgradeCode("WORKSPACE_RECOVERY_REQUIRED")).toBeNull();
  });
});
