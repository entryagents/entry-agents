import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { classifyManagedOccurrenceRunEntry } from "./scheduled-occurrence-run-entry";
const run = "wrun_01J00000000000000000000000";
const marked = {
  managedOccurrenceLaunch: {
    occurrenceId: "01234567-89ab-cdef-0123-456789abcdef",
    launchToken: "a".repeat(64),
  },
  userId: "owner",
  automationId: "auto",
  automationRunId: "arun_fixture",
  sessionId: "session",
  chatId: "chat",
  assistantId: "assistant",
  overrideModelId: "fixture-model",
  overrideReasoningEffort: null,
  authSession: null,
  inputMessagesPersisted: true,
  unattended: true,
  sandboxFreeOnly: true,
  autoCommitEnabled: false,
  autoCreatePrEnabled: false,
  messages: [
    {
      id: "message",
      role: "user",
      parts: [{ type: "text", text: "synthetic" }],
    },
  ],
};
test("legacy starts remain legacy; staged shape is not authority", () => {
  const { managedOccurrenceLaunch: _, ...legacy } = marked;
  expect(classifyManagedOccurrenceRunEntry(legacy, run)).toEqual({
    kind: "legacy",
  });
  expect(classifyManagedOccurrenceRunEntry(marked, run)).toMatchObject({
    kind: "marked",
    scope: { ownerId: "owner", workflowRunId: run, userMessageId: "message" },
  });
});
test("malformed/alternate marked starts never downgrade to legacy", () => {
  const cases = [
    { ...marked, managedOccurrenceLaunch: undefined },
    { ...marked, managedOccurrenceLaunch: null },
    {
      ...marked,
      managedOccurrenceLaunch: {
        ...marked.managedOccurrenceLaunch,
        launchToken: "bad",
      },
    },
    {
      ...marked,
      managedOccurrenceLaunch: {
        ...marked.managedOccurrenceLaunch,
        extra: true,
      },
    },
    { ...marked, sessionId: "" },
    { ...marked, authSession: {} },
    { ...marked, inputMessagesPersisted: false },
    { ...marked, unattended: false },
    { ...marked, sandboxFreeOnly: false },
    { ...marked, autoCommitEnabled: true },
    { ...marked, agentOptions: {} },
    { ...marked, modelId: "alternate" },
    { ...marked, prReviewRunId: "pr" },
    { ...marked, isContinuationSegment: true },
    { ...marked, messages: [] },
    {
      ...marked,
      messages: [
        {
          id: "message",
          role: "assistant",
          parts: [{ type: "text", text: "bad" }],
        },
      ],
    },
  ];
  for (const value of cases)
    expect(classifyManagedOccurrenceRunEntry(value, run)).toEqual({
      kind: "held",
    });
  expect(classifyManagedOccurrenceRunEntry(marked, "foreign")).toEqual({
    kind: "held",
  });
});
test("actual workflow hard-off marker gate precedes stream and durable steps", () => {
  const code = readFileSync(
    new URL("../../app/workflows/chat.ts", import.meta.url),
    "utf8",
  );
  const start = code.indexOf(
    "export async function runAgentWorkflow(options: Options)",
  );
  const block = code.slice(
    start,
    code.indexOf("let admittedSegmentDigest", start),
  );
  expect(block).toContain(
    "classifyManagedOccurrenceRunEntry(options, workflowRunId).kind",
  );
  expect(block.indexOf("classifyManagedOccurrenceRunEntry")).toBeLessThan(
    block.indexOf("getWritable<UIMessageChunk>"),
  );
  expect(block.indexOf("return;")).toBeLessThan(
    block.indexOf("getWritable<UIMessageChunk>"),
  );
});
