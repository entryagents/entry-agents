import { describe, expect, test } from "bun:test";
import {
  readUIMessageStream,
  uiMessageChunkSchema,
  type UIMessageChunk,
} from "ai";
import type { WebAgentUIMessage } from "@/app/types";
import {
  createSyntheticTerminalTextReceipt,
  resolveSyntheticTerminalTextIndex,
  stripSyntheticTerminalProviderMetadata,
  syntheticTerminalProviderMetadata,
  syntheticTerminalTextPart,
} from "./synthetic-terminal-text";

const serializeForStorage = (value: unknown) => JSON.stringify(value);

const text =
  "The model request was interrupted before finishing. Send your next message or switch models if the issue persists.";
const receipt = createSyntheticTerminalTextReceipt(
  "wrun_fixture",
  "setup-error",
  text,
);
const marked = syntheticTerminalTextPart(receipt);
const plain = { type: "text" as const, text };
const metadata = { turnError: text, syntheticTerminalText: receipt };

describe("server-authored terminal text provenance", () => {
  test("requires exact unique identity, not wording or position", () => {
    expect(resolveSyntheticTerminalTextIndex(metadata, [plain, marked])).toBe(
      1,
    );
    expect(resolveSyntheticTerminalTextIndex(metadata, [marked, plain])).toBe(
      0,
    );
    expect(
      resolveSyntheticTerminalTextIndex({ turnError: text }, [marked]),
    ).toBeUndefined();
    expect(
      resolveSyntheticTerminalTextIndex(metadata, [plain]),
    ).toBeUndefined();
    expect(
      resolveSyntheticTerminalTextIndex(metadata, [marked, marked]),
    ).toBeUndefined();
    expect(
      resolveSyntheticTerminalTextIndex(
        { ...metadata, turnError: "Different failure" },
        [marked],
      ),
    ).toBeUndefined();
    expect(
      resolveSyntheticTerminalTextIndex(metadata, [
        { ...marked, text: "Different text" },
      ]),
    ).toBeUndefined();
    expect(
      resolveSyntheticTerminalTextIndex({ syntheticTerminalText: receipt }, [
        marked,
      ]),
    ).toBeUndefined();
    expect(
      resolveSyntheticTerminalTextIndex(
        { ...metadata, syntheticTerminalText: null },
        [marked],
      ),
    ).toBeUndefined();
  });
  test("real AI SDK transport and JSON storage preserve exact identity", async () => {
    const chunks: UIMessageChunk[] = [
      { type: "start", messageId: "fixture-assistant" },
      { type: "text-start", id: "real" },
      { type: "text-delta", id: "real", delta: text },
      { type: "text-end", id: "real" },
      { type: "message-metadata", messageMetadata: metadata },
      {
        type: "text-start",
        id: "server-notice",
        providerMetadata: syntheticTerminalProviderMetadata(receipt),
      },
      { type: "text-delta", id: "server-notice", delta: text },
      { type: "text-end", id: "server-notice" },
      { type: "finish" },
    ];
    const decoded = await Promise.all(
      chunks.map(async (chunk) => {
        const parsed = await uiMessageChunkSchema().validate?.(
          JSON.parse(serializeForStorage(chunk)),
        );
        if (!parsed?.success) throw new Error("UI chunk validation failed");
        return parsed.value;
      }),
    );
    const stream = new ReadableStream<UIMessageChunk>({
      start(controller) {
        for (const chunk of decoded) controller.enqueue(chunk);
        controller.close();
      },
    });
    let result: WebAgentUIMessage | undefined;
    for await (const message of readUIMessageStream<WebAgentUIMessage>({
      stream,
      terminateOnError: true,
    }))
      result = message;
    expect(result).toBeDefined();
    const stored = JSON.parse(serializeForStorage(result)) as WebAgentUIMessage;
    expect(
      stored.parts
        .filter((part) => part.type === "text")
        .map((part) => part.text),
    ).toEqual([text, text]);
    expect(
      resolveSyntheticTerminalTextIndex(stored.metadata, stored.parts),
    ).toBe(1);
    expect(stored.parts[0]).not.toHaveProperty("providerMetadata");
    expect(stored.parts[1]).toMatchObject(marked);
  });
  test("internal provenance never becomes outbound provider options", () => {
    expect(stripSyntheticTerminalProviderMetadata(marked)).toEqual(plain);
    const mixed = {
      ...marked,
      providerMetadata: {
        ...marked.providerMetadata,
        openai: { itemId: "safe-other" },
      },
    };
    expect(stripSyntheticTerminalProviderMetadata(mixed)).toEqual({
      ...plain,
      providerMetadata: { openai: { itemId: "safe-other" } },
    });
    expect(stripSyntheticTerminalProviderMetadata(plain)).toBe(plain);
  });
});
