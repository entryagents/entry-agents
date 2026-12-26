import { describe, test, expect } from "bun:test";
import { Chat } from "@ai-sdk/react";
import type { UIMessage, UIMessageChunk } from "ai";
import { reconcilePassiveSnapshot } from "./passive-snapshot-reconciliation";

async function until(predicate: () => boolean) {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("SDK did not consume scripted chunk");
}

describe("passive snapshots during real AI SDK resume", () => {
  test("does not inject checkpoint into messages owned by active SDK response", async () => {
    let writer!: ReadableStreamDefaultController<UIMessageChunk>;
    const stream = new ReadableStream<UIMessageChunk>({
      start(controller) {
        writer = controller;
      },
    });
    const chat = new Chat<UIMessage>({
      id: "chat",
      messages: [
        { id: "u1", role: "user", parts: [{ type: "text", text: "test" }] },
      ],
      transport: {
        sendMessages: async () => {
          throw new Error("no paid inference");
        },
        reconnectToStream: async () => stream,
      },
    });
    const pending = chat.resumeStream();
    writer.enqueue({ type: "start", messageId: "a1" });
    writer.enqueue({ type: "text-start", id: "text-1" });
    writer.enqueue({ type: "text-delta", id: "text-1", delta: "Front" });
    await until(
      () =>
        chat.messages
          .at(-1)
          ?.parts.some((p) => p.type === "text" && p.text === "Front") === true,
    );
    const checkpoint: UIMessage[] = [
      chat.messages[0]!,
      {
        id: "a1",
        role: "assistant",
        parts: [{ type: "text", text: "Frontend server ahead" }],
      },
    ];
    // First reproduce the hazard without involving the recovery helper.
    chat.messages = checkpoint;
    expect(chat.messages.at(-1)?.parts[0]).toMatchObject({
      type: "text",
      text: "Frontend server ahead",
    });
    writer.enqueue({ type: "text-delta", id: "text-1", delta: "e" });
    await until(
      () =>
        chat.messages
          .at(-1)
          ?.parts.some((p) => p.type === "text" && p.text === "Fronte") ===
        true,
    );
    // The checkpoint was overwritten by the SDK's next frame.
    let mergeCount = 0;
    try {
      const reconciled = await reconcilePassiveSnapshot({
        snapshot: { isStreaming: true, messages: checkpoint },
        observedRun: "run-1",
        currentRun: () => "run-1",
        hasActiveSend: () => false,
        hasLocalStream: () => true,
        detachLocalStream: async () => {
          throw new Error("must not detach active stream");
        },
        mergeMessages: (messages) => {
          mergeCount += 1;
          chat.messages = messages;
        },
        onSettled: () => {
          throw new Error("active run not settled");
        },
      });
      writer.enqueue({ type: "text-delta", id: "text-1", delta: "nd" });
      writer.enqueue({ type: "text-end", id: "text-1" });
      writer.enqueue({ type: "finish", finishReason: "stop" });
      writer.close();
      await pending;
      // The SDK's activeResponse owns stream state. A direct messages write
      // races against its next frame; either retain the checkpoint durably
      // or leave recovery to the serialized reconnect path.
      expect(reconciled).toBe(false);
      expect(mergeCount).toBe(0);
      expect(chat.messages.at(-1)?.parts[0]).toMatchObject({
        type: "text",
        text: "Frontend",
      });
    } finally {
      if (chat.status === "streaming") {
        try {
          writer.close();
        } catch {
          // The SDK may already have closed the test stream.
        }
        await pending.catch(() => {});
      }
    }
  });
});
