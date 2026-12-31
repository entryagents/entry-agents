import { expect, test } from "bun:test";
import { verifyStagedStartupPreflightGateStep } from "./startup-preflight-gate";

test("real staged ownership-first gate stays hard-off for every input", async () => {
  expect(
    await verifyStagedStartupPreflightGateStep({
      userId: "fixture",
      sessionId: "session",
      chatId: "chat",
      workflowRunId: "run",
      userMessageId: "message",
    }),
  ).toBe(false);
});
