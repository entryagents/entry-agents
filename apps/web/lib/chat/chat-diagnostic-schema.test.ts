import { expect, test } from "bun:test";
import {
  diagnosticEventSchema,
  sanitizeDiagnosticDetails,
} from "./chat-diagnostic-schema";

test("stream divergence diagnostics preserve bounded revision signal", () => {
  for (const details of [
    { reason: "server-ahead-of-stream" },
    { progressSignal: "legacy-timestamp" },
    {
      progressSignal: "checkpoint-revision",
      serverAssistantCheckpointRevision: 9,
    },
    {
      progressSignal: "checkpoint-revision",
      serverAssistantCheckpointRevision: null,
    },
  ]) {
    expect(
      diagnosticEventSchema.safeParse({
        eventType: "stream-divergence",
        details,
      }).success,
    ).toBe(true);
    expect(sanitizeDiagnosticDetails("stream-divergence", details)).toEqual(
      details,
    );
  }
  for (const details of [
    { progressSignal: "unsupported" },
    { serverAssistantCheckpointRevision: -1 },
    { serverAssistantCheckpointRevision: 2147483648 },
    { serverAssistantCheckpointRevision: 1.5 },
    { serverAssistantCheckpointRevision: "secret" },
    { progressSignal: "legacy-timestamp", message: "secret" },
  ]) {
    expect(
      diagnosticEventSchema.safeParse({
        eventType: "stream-divergence",
        details,
      }).success,
    ).toBe(false);
  }
});
