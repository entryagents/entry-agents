import { describe, expect, test } from "bun:test";
import type { UIMessage } from "ai";
import { BotVerificationUnavailableError } from "./bot-protection/turnstile-client";
import {
  AbortableChatTransport,
  STREAM_RECONNECT_MAX_DURATION_MS,
} from "./abortable-chat-transport";

function makeSseResponse(chunks: unknown[], workflowRunId = "run_1"): Response {
  const payload = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("");
  return new Response(payload, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "x-workflow-run-id": workflowRunId,
    },
  });
}

async function readAllChunks<T>(stream: ReadableStream<T>): Promise<T[]> {
  const reader = stream.getReader();
  const out: T[] = [];
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    out.push(next.value);
  }
  return out;
}

function asFetch(
  fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return fn as unknown as typeof fetch;
}

describe("AbortableChatTransport durability", () => {
  test("extends reconnect resilience window to 30 minutes", () => {
    expect(STREAM_RECONNECT_MAX_DURATION_MS).toBe(30 * 60 * 1000);
  });

  test("recovers when initial POST network fails after server already started the run", async () => {
    let calls = 0;
    const mockFetch = asFetch(async (input, init) => {
      calls += 1;
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/chat" && init?.method === "POST") {
        throw new TypeError("Failed to fetch");
      }
      if (url === "/api/sessions/sess_1/chats/chat_1") {
        return Response.json({
          status: "running",
          isStreaming: true,
          chat: { activeStreamId: "run_active_1" },
          messages: [],
        });
      }
      if (url.startsWith("/api/chat/chat_1/stream")) {
        return makeSseResponse(
          [
            { type: "start", messageId: "msg_1" },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "Recovered" },
            { type: "text-end", id: "t1" },
            { type: "finish" },
          ],
          "run_active_1",
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    let reconnectNotified = false;
    const transport = new AbortableChatTransport<UIMessage>({
      api: "/api/chat",
      fetch: mockFetch,
      body: { sessionId: "sess_1", chatId: "chat_1" },
      onReconnectNeeded: () => {
        reconnectNotified = true;
      },
    });

    const stream = await transport.sendMessages({
      trigger: "submit-message",
      chatId: "chat_1",
      messages: [
        {
          id: "u_1",
          role: "user",
          parts: [{ type: "text", text: "hi" }],
        },
      ],
    });

    const chunks = await readAllChunks(stream);
    expect(reconnectNotified).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(chunks.some((c) => c.type === "finish")).toBe(true);
  });

  test("handles 409 completed turn on POST retry without throwing an error", async () => {
    const mockFetch = asFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/chat" && init?.method === "POST") {
        return Response.json({ error: "Already completed" }, { status: 409 });
      }
      if (url === "/api/sessions/sess_1/chats/chat_2") {
        return Response.json({
          status: "completed",
          isStreaming: false,
          chat: { activeStreamId: null },
          messages: [
            { id: "u_2", role: "user", parts: [] },
            { id: "a_2", role: "assistant", parts: [] },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    let reconnectNotified = false;
    let completedSnapshotNotified = false;
    const transport = new AbortableChatTransport<UIMessage>({
      api: "/api/chat",
      fetch: mockFetch,
      body: { sessionId: "sess_1", chatId: "chat_2" },
      onReconnectNeeded: () => {
        reconnectNotified = true;
      },
      onCompletedSnapshotNeeded: () => {
        completedSnapshotNotified = true;
      },
    });

    const stream = await transport.sendMessages({
      trigger: "submit-message",
      chatId: "chat_2",
      messages: [
        {
          id: "u_2",
          role: "user",
          parts: [{ type: "text", text: "done?" }],
        },
      ],
    });

    const chunks = await readAllChunks(stream);
    expect(reconnectNotified).toBe(false);
    expect(completedSnapshotNotified).toBe(true);
    expect(chunks.some((c) => c.type === "finish")).toBe(true);
  });

  test("retries transient 503 stream responses instead of terminating early", async () => {
    let streamAttempts = 0;
    const mockFetch = asFetch(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/chat/chat_3/stream")) {
        streamAttempts += 1;
        if (streamAttempts === 1) {
          return new Response("Unavailable", { status: 503 });
        }
        return makeSseResponse([
          { type: "start", messageId: "msg_3" },
          { type: "finish" },
        ]);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const transport = new AbortableChatTransport<UIMessage>({
      api: "/api/chat",
      fetch: mockFetch,
    });

    const stream = await transport.reconnectToStream({ chatId: "chat_3" });
    expect(stream).not.toBeNull();
    const chunks = await readAllChunks(stream!);
    expect(streamAttempts).toBe(2);
    expect(chunks.some((c) => c.type === "finish")).toBe(true);
  });

  test("reconnectToStream returns ReadableStream immediately without blocking on slow first chunk", async () => {
    let releaseFirstChunk!: () => void;
    const firstChunkGate = new Promise<void>((resolve) => {
      releaseFirstChunk = resolve;
    });

    const mockFetch = asFetch(async () => {
      const slowBody = new ReadableStream<Uint8Array>({
        async start(controller) {
          await firstChunkGate;
          const encoder = new TextEncoder();
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: "start", messageId: "msg_slow" })}\n\ndata: ${JSON.stringify({ type: "finish" })}\n\n`,
            ),
          );
          controller.close();
        },
      });
      return new Response(slowBody, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "x-workflow-run-id": "run_slow",
        },
      });
    });

    const transport = new AbortableChatTransport<UIMessage>({
      api: "/api/chat",
      fetch: mockFetch,
    });

    // Must resolve before releaseFirstChunk() is called.
    const stream = await transport.reconnectToStream({ chatId: "chat_slow" });
    expect(stream).not.toBeNull();

    releaseFirstChunk();
    const chunks = await readAllChunks(stream!);
    expect(chunks.some((c) => c.type === "finish")).toBe(true);
  });

  test("reconnectToStream closes cleanly when server returns 204", async () => {
    const mockFetch = asFetch(async () => new Response(null, { status: 204 }));
    const transport = new AbortableChatTransport<UIMessage>({
      api: "/api/chat",
      fetch: mockFetch,
    });

    const stream = await transport.reconnectToStream({ chatId: "chat_204" });
    if (stream !== null) {
      const chunks = await readAllChunks(stream);
      expect(chunks).toEqual([]);
    }
  });

  test("retained reader finishes its exact settled turn even while a queued successor runs", async () => {
    let snapshots = 0;
    let reconnects = 0;
    const expectedIds: (string | null)[] = [];
    let settledMessages: UIMessage[] | undefined;
    const previous: UIMessage = {
      id: "old-assistant",
      role: "assistant",
      parts: [{ type: "text", text: "committed old turn" }],
    };
    const successor: UIMessage = {
      id: "new-user",
      role: "user",
      parts: [{ type: "text", text: "queued successor" }],
    };
    const mockFetch = asFetch(async (input, init) => {
      const url = String(input);
      if (url.includes("/stream")) {
        reconnects++;
        expectedIds.push(
          new Headers(init?.headers).get("x-entry-expected-run-id"),
        );
        if (reconnects === 1)
          return new Response(null, {
            status: 204,
            headers: { "x-entry-settled-stream-id": "wrun_old" },
          });
        return makeSseResponse([
          { type: "start", messageId: "successor-assistant" },
          { type: "finish" },
        ]);
      }
      if (url === "/api/sessions/sess_1/chats/chat_settled") {
        snapshots++;
        return Response.json({
          status: "running",
          isStreaming: true,
          chat: {
            activeStreamId: "wrun_next",
            lastSettledStreamId: "wrun_old",
          },
          messages: [previous, successor],
        });
      }
      throw new Error("Unexpected fetch: " + url);
    });
    const transport = new AbortableChatTransport<UIMessage>({
      api: "/api/chat",
      fetch: mockFetch,
      body: { sessionId: "sess_1", chatId: "chat_settled" },
      initialStartIndex: 10,
      onCompletedSnapshotNeeded: (messages?: UIMessage[]) => {
        settledMessages = messages;
      },
    });
    transport.setActiveWorkflowRunId("wrun_old");
    const stream = await transport.reconnectToStream({
      chatId: "chat_settled",
    });
    const chunks = await readAllChunks(stream!);
    expect(expectedIds).toEqual(["wrun_old"]);
    expect(chunks.map((c) => c.type)).toEqual(["finish"]);
    expect(snapshots).toBe(1);
    expect(settledMessages).toEqual([previous, successor]);
    expect(transport.getActiveWorkflowRunId()).toBeNull();
  });
  test("resync marker with scoped snapshot stops stale parser without attaching multiple successors", async () => {
    let attempts = 0;
    let snapshot: UIMessage[] | undefined;
    const messages: UIMessage[] = [
      {
        id: "r2",
        role: "assistant",
        parts: [{ type: "text", text: "committed R2" }],
      },
      { id: "u3", role: "user", parts: [{ type: "text", text: "R3" }] },
    ];
    const transport = new AbortableChatTransport<UIMessage>({
      api: "/api/chat",
      body: { sessionId: "s", chatId: "c" },
      initialStartIndex: 400,
      onCompletedSnapshotNeeded: (m) => {
        snapshot = m;
      },
      fetch: asFetch(async (input, init) => {
        if (String(input).includes("/stream")) {
          attempts++;
          expect(
            new Headers(init?.headers).get("x-entry-expected-run-id"),
          ).toBe("wrun_r1");
          if (attempts === 1)
            return new Response(null, {
              status: 204,
              headers: { "x-entry-resync-required": "1" },
            });
          return makeSseResponse(
            [{ type: "start", messageId: "wrong-parser" }, { type: "finish" }],
            "wrun_r3",
          );
        }
        return Response.json({
          status: "running",
          isStreaming: true,
          chat: { activeStreamId: "wrun_r3", lastSettledStreamId: "wrun_r2" },
          messages,
        });
      }),
    });
    transport.setActiveWorkflowRunId("wrun_r1");
    const chunks = await readAllChunks(
      (await transport.reconnectToStream({ chatId: "c" }))!,
    );
    expect(chunks.map((c) => c.type)).toEqual(["finish"]);
    expect(attempts).toBe(1);
    expect(snapshot).toEqual(messages);
    expect(transport.getActiveWorkflowRunId()).toBeNull();
  });
  test("resync marker cannot finish fresh parser or reader whose snapshot still owns expected run", async () => {
    await Promise.all(
      [0, 10].map(async (initialStartIndex) => {
        let attempts = 0;
        let applied = false;
        const transport = new AbortableChatTransport<UIMessage>({
          api: "/api/chat",
          body: { sessionId: "s", chatId: "c" },
          initialStartIndex,
          onCompletedSnapshotNeeded: () => {
            applied = true;
          },
          fetch: asFetch(async (input) => {
            if (String(input).includes("/stream")) {
              attempts++;
              if (attempts === 1)
                return new Response(null, {
                  status: 204,
                  headers: { "x-entry-resync-required": "1" },
                });
              return makeSseResponse(
                [{ type: "start", messageId: "current" }, { type: "finish" }],
                "wrun_old",
              );
            }
            return Response.json({
              status: "running",
              isStreaming: true,
              chat: { activeStreamId: "wrun_old" },
              messages: [],
            });
          }),
        });
        transport.setActiveWorkflowRunId("wrun_old");
        const chunks = await readAllChunks(
          (await transport.reconnectToStream({ chatId: "c" }))!,
        );
        expect(chunks.map((c) => c.type)).toEqual(["start", "finish"]);
        expect(applied).toBe(false);
        expect(transport.getActiveWorkflowRunId()).toBe("wrun_old");
      }),
    );
  });
  test("mismatched settled IDs and fresh zero-cursor readers never synthesize a settled finish", async () => {
    await Promise.all(
      [10, 0].map(async (startIndex) => {
        let attempts = 0;
        let settled = false;
        const requested: (string | null)[] = [];
        const transport = new AbortableChatTransport<UIMessage>({
          api: "/api/chat",
          body: { sessionId: "sess_1", chatId: "fresh" },
          initialStartIndex: startIndex,
          onCompletedSnapshotNeeded: () => {
            settled = true;
          },
          fetch: asFetch(async (input, init) => {
            if (String(input).includes("/stream")) {
              attempts++;
              requested.push(
                new Headers(init?.headers).get("x-entry-expected-run-id"),
              );
              if (attempts === 1)
                return new Response(null, {
                  status: 204,
                  headers: {
                    "x-entry-settled-stream-id":
                      startIndex === 0 ? "wrun_old" : "wrun_other",
                  },
                });
              return makeSseResponse(
                [
                  { type: "start", messageId: "new-assistant" },
                  { type: "finish" },
                ],
                "wrun_next",
              );
            }
            return Response.json({
              status: "running",
              isStreaming: true,
              messages: [],
            });
          }),
        });
        transport.setActiveWorkflowRunId("wrun_old");
        const stream = await transport.reconnectToStream({ chatId: "fresh" });
        expect((await readAllChunks(stream!)).map((c) => c.type)).toEqual([
          "start",
          "finish",
        ]);
        expect(requested).toEqual(
          startIndex === 0 ? [null, null] : ["wrun_old", "wrun_old"],
        );
        expect(settled).toBe(false);
        expect(transport.getActiveWorkflowRunId()).toBe("wrun_next");
      }),
    );
  });
  test("reconnectToStream sends x-entry-mid-turn header and waits on 204 while snapshot reports queued", async () => {
    let streamAttempts = 0;
    let sawMidTurnHeader = false;
    let snapshotCalls = 0;

    const mockFetch = asFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/chat/chat_reload/stream")) {
        streamAttempts += 1;
        const headers = new Headers(init?.headers);
        if (headers.get("x-entry-mid-turn") === "1") {
          sawMidTurnHeader = true;
        }
        if (streamAttempts === 1) {
          return new Response(null, { status: 204 });
        }
        return makeSseResponse([
          { type: "start", messageId: "msg_reload" },
          { type: "finish" },
        ]);
      }
      if (url === "/api/sessions/sess_1/chats/chat_reload") {
        snapshotCalls += 1;
        return Response.json({
          status: "queued",
          isStreaming: true,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const transport = new AbortableChatTransport<UIMessage>({
      api: "/api/chat",
      fetch: mockFetch,
      body: { sessionId: "sess_1", chatId: "chat_reload" },
    });

    const stream = await transport.reconnectToStream({
      chatId: "chat_reload",
    });
    expect(stream).not.toBeNull();
    const chunks = await readAllChunks(stream!);
    expect(sawMidTurnHeader).toBe(true);
    expect(snapshotCalls).toBe(1);
    expect(streamAttempts).toBe(2);
    expect(chunks.some((c) => c.type === "finish")).toBe(true);
  });

  test("abort({ preserveInFlightSend: true }) lets in-flight POST finish and closes stream without reconnecting", async () => {
    let markPostStarted!: () => void;
    const postStarted = new Promise<void>((resolve) => {
      markPostStarted = resolve;
    });
    let releasePost!: () => void;
    const postGate = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    let postAborted = false;
    let postCompleted = false;
    let reconnectCalls = 0;

    const mockFetch = asFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/chat" && init?.method === "POST") {
        init.signal?.addEventListener("abort", () => {
          postAborted = true;
        });
        markPostStarted();
        await postGate;
        postCompleted = true;
        return makeSseResponse([
          { type: "start", messageId: "msg_bg" },
          { type: "finish" },
        ]);
      }
      if (url.startsWith("/api/chat/chat_bg/stream")) {
        reconnectCalls += 1;
        return makeSseResponse([{ type: "finish" }]);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const transport = new AbortableChatTransport<UIMessage>({
      api: "/api/chat",
      fetch: mockFetch,
      body: { sessionId: "sess_1", chatId: "chat_bg" },
    });

    const stream = await transport.sendMessages({
      trigger: "submit-message",
      chatId: "chat_bg",
      messages: [
        {
          id: "u_bg",
          role: "user",
          parts: [{ type: "text", text: "run in background" }],
        },
      ],
    });

    const readPromise = readAllChunks(stream);
    await postStarted;

    // Simulate navigating away while POST /api/chat is still in flight.
    transport.abort({ preserveInFlightSend: true });
    expect(postAborted).toBe(false);

    releasePost();
    const chunks = await readPromise;

    expect(postAborted).toBe(false);
    expect(postCompleted).toBe(true);
    expect(reconnectCalls).toBe(0);
    expect(chunks).toEqual([]);
  });

  test("abort({ preserveInFlightSend: true }) stops active SSE reading without entering reconnect loop", async () => {
    let reconnectCalls = 0;
    let streamCancelled = false;

    const mockFetch = asFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/chat" && init?.method === "POST") {
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ type: "start", messageId: "msg_sse" })}\n\n`,
              ),
            );
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(body, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream",
            "x-workflow-run-id": "run_sse",
          },
        });
      }
      if (url.startsWith("/api/chat/chat_sse/stream")) {
        reconnectCalls += 1;
        return makeSseResponse([{ type: "finish" }]);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const transport = new AbortableChatTransport<UIMessage>({
      api: "/api/chat",
      fetch: mockFetch,
      body: { sessionId: "sess_1", chatId: "chat_sse" },
    });

    const stream = await transport.sendMessages({
      trigger: "submit-message",
      chatId: "chat_sse",
      messages: [
        {
          id: "u_sse",
          role: "user",
          parts: [{ type: "text", text: "stream then leave" }],
        },
      ],
    });

    const reader = stream.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);

    transport.abort({ preserveInFlightSend: true });

    while (!(await reader.read()).done) {
      // Drain remaining closed/empty items if any
    }

    expect(streamCancelled).toBe(true);
    expect(reconnectCalls).toBe(0);
  });

  test("abort() without preserveInFlightSend aborts an in-flight POST immediately", async () => {
    let postAborted = false;

    const mockFetch = asFetch(async (_input, init) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            postAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    });

    const transport = new AbortableChatTransport<UIMessage>({
      api: "/api/chat",
      fetch: mockFetch,
      body: { sessionId: "sess_1", chatId: "chat_stop" },
    });

    const stream = await transport.sendMessages({
      trigger: "submit-message",
      chatId: "chat_stop",
      messages: [
        {
          id: "u_stop",
          role: "user",
          parts: [{ type: "text", text: "stop me" }],
        },
      ],
    });

    const readPromise = readAllChunks(stream).catch((err) => err);
    await new Promise((resolve) => setTimeout(resolve, 10));
    transport.abort();

    const result = await readPromise;
    expect(postAborted).toBe(true);
    expect(result).toBeInstanceOf(Error);
  });

  test("keepalive comments refresh transport liveness without advancing lastUiChunkAt, and reconnect sends x-entry-expected-run-id", async () => {
    const encoder = new TextEncoder();
    const harness: {
      reconnectExpectedRunId: string | null;
      emitKeepalive: (() => void) | null;
      closeFirstStream: (() => void) | null;
    } = {
      reconnectExpectedRunId: null,
      emitKeepalive: null,
      closeFirstStream: null,
    };

    const customFetch = (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/stream")) {
        harness.reconnectExpectedRunId = new Headers(init?.headers).get(
          "x-entry-expected-run-id",
        );
        return new Response(
          encoder.encode(
            'data: {"type":"text-delta","id":"t1","delta":" resumed"}\n\ndata: {"type":"finish","finishReason":"stop"}\n\n',
          ),
          {
            status: 200,
            headers: {
              "Content-Type": "text/event-stream",
              "x-workflow-run-id": "wrun_seg_2",
            },
          },
        );
      }

      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"type":"start","messageId":"m1"}\n\ndata: {"type":"text-start","id":"t1"}\n\ndata: {"type":"text-delta","id":"t1","delta":"hi"}\n\n',
            ),
          );
          harness.emitKeepalive = () => {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          };
          harness.closeFirstStream = () => {
            controller.close();
          };
        },
      });
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "x-workflow-run-id": "wrun_seg_1",
        },
      });
    }) as unknown as typeof globalThis.fetch;

    const transport = new AbortableChatTransport({
      api: "/api/chat",
      body: { sessionId: "sess-1", chatId: "chat-1" },
      prepareReconnectToStreamRequest: ({ id }) => ({
        api: `/api/chat/${id}/stream`,
      }),
      fetch: customFetch,
    });

    const stream = await transport.sendMessages({
      chatId: "chat-1",
      trigger: "submit-message",
      messageId: undefined,
      abortSignal: undefined,
      messages: [
        {
          id: "u1",
          role: "user",
          parts: [{ type: "text", text: "hello" }],
        },
      ],
    });

    const reader = stream.getReader();
    // Read initial 3 UI chunks
    await reader.read();
    await reader.read();
    await reader.read();

    expect(transport.getActiveWorkflowRunId()).toBe("wrun_seg_1");
    const uiChunkAtBeforeKeepalive = transport.getLastUiChunkReceivedAt();
    const byteAtBeforeKeepalive = transport.getLastChunkReceivedAt();
    expect(uiChunkAtBeforeKeepalive).toBeGreaterThan(0);

    // Wait briefly then send a raw SSE keepalive comment while starting next read
    await new Promise((resolve) => setTimeout(resolve, 25));
    const nextReadPromise = reader.read();
    harness.emitKeepalive?.();
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Transport byte timestamp advanced from : keepalive, but UI chunk timestamp did NOT
    expect(transport.getLastChunkReceivedAt()).toBeGreaterThan(
      byteAtBeforeKeepalive,
    );
    expect(transport.getLastUiChunkReceivedAt()).toBe(uiChunkAtBeforeKeepalive);

    // Close stream without finish -> triggers reconnect with x-entry-expected-run-id: wrun_seg_1
    harness.closeFirstStream?.();
    const resumedChunk = await nextReadPromise;
    expect(resumedChunk.done).toBe(false);
    expect(harness.reconnectExpectedRunId).toBe("wrun_seg_1");
    expect(transport.getActiveWorkflowRunId()).toBe("wrun_seg_2");
    expect(transport.getLastUiChunkReceivedAt()).toBeGreaterThan(
      uiChunkAtBeforeKeepalive,
    );

    // Drain remaining chunks cleanly
    while (!(await reader.read()).done) {
      // drain
    }
  });
});

describe("active workflow run id across reconnects", () => {
  test("reconnectToStream preserves a handoff run id instead of nulling it", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(null, { status: 204 })) as unknown as typeof fetch;
    try {
      const transport = new AbortableChatTransport({
        api: "/api/chat",
        initialStartIndex: 0,
      });
      transport.setActiveWorkflowRunId("wrun_next");
      await transport.reconnectToStream({ chatId: "chat_handoff" });
      expect(transport.getActiveWorkflowRunId()).toBe("wrun_next");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("selfhost proof-bound POST uncertainty", () => {
  for (const failure of ["network", "503", "403"] as const) {
    test(`does not re-POST ${failure} when a durable receipt is missing`, async () => {
      const mode = process.env.NEXT_PUBLIC_ENTRY_BOT_PROTECTION;
      const sitekey = process.env.NEXT_PUBLIC_TURNSTILE_SITEKEY;
      process.env.NEXT_PUBLIC_ENTRY_BOT_PROTECTION = "turnstile";
      process.env.NEXT_PUBLIC_TURNSTILE_SITEKEY = "test-sitekey";
      let posts = 0,
        reads = 0;
      try {
        const transport = new AbortableChatTransport<UIMessage>({
          api: "/api/chat",
          body: { sessionId: "s", chatId: "c" },
          fetch: asFetch(async (input, init) => {
            if (input === "/api/chat" && init?.method === "POST") {
              posts++;
              expect(
                new Headers(init.headers).has(
                  "x-entry-local-selfhost-new-turn",
                ),
              ).toBe(false);
              if (failure === "network") throw new TypeError("Failed to fetch");
              return new Response("Temporary error", {
                status: Number(failure),
              });
            }
            reads++;
            return Response.json({
              isStreaming: true,
              chat: { activeStreamId: "unrelated" },
              messages: [],
            });
          }),
        });
        await expect(
          transport
            .sendMessages({
              trigger: "submit-message",
              chatId: "c",
              messages: [
                {
                  id: "new-u",
                  role: "user",
                  parts: [{ type: "text", text: "hi" }],
                },
              ],
            })
            .then(readAllChunks),
        ).rejects.toThrow();
        expect(posts).toBe(1);
        expect(reads).toBe(1); // No attachment to an unrelated active run.
      } finally {
        if (mode === undefined)
          delete process.env.NEXT_PUBLIC_ENTRY_BOT_PROTECTION;
        else process.env.NEXT_PUBLIC_ENTRY_BOT_PROTECTION = mode;
        if (sitekey === undefined)
          delete process.env.NEXT_PUBLIC_TURNSTILE_SITEKEY;
        else process.env.NEXT_PUBLIC_TURNSTILE_SITEKEY = sitekey;
      }
    });
  }
});

async function inSelfhostMode(run: () => Promise<void>) {
  const old = {
    node: process.env.NODE_ENV,
    mode: process.env.NEXT_PUBLIC_ENTRY_BOT_PROTECTION,
    key: process.env.NEXT_PUBLIC_TURNSTILE_SITEKEY,
  };
  const env = process.env as Record<string, string | undefined>;
  env.NODE_ENV = "production";
  process.env.NEXT_PUBLIC_ENTRY_BOT_PROTECTION = "turnstile";
  process.env.NEXT_PUBLIC_TURNSTILE_SITEKEY = "fixture-sitekey";
  try {
    await run();
  } finally {
    for (const [key, value] of [
      ["NODE_ENV", old.node],
      ["NEXT_PUBLIC_ENTRY_BOT_PROTECTION", old.mode],
      ["NEXT_PUBLIC_TURNSTILE_SITEKEY", old.key],
    ] as const) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
}

describe("selfhost exact receipt and human-tool boundaries", () => {
  test("lost POST response attaches only after exact new user receipt; GET does not replay", async () =>
    inSelfhostMode(async () => {
      let posts = 0,
        snapshots = 0,
        streams = 0;
      const transport = new AbortableChatTransport<UIMessage>({
        api: "/api/chat",
        body: { sessionId: "s", chatId: "c" },
        fetch: asFetch(async (input, init) => {
          if (input === "/api/chat" && init?.method === "POST") {
            posts++;
            throw new TypeError("lost");
          }
          if (input === "/api/sessions/s/chats/c") {
            snapshots++;
            return Response.json({
              status: "running",
              isStreaming: true,
              chat: { activeStreamId: "current" },
              messages: [{ id: "u", role: "user" }],
            });
          }
          if (String(input).startsWith("/api/chat/c/stream")) {
            streams++;
            return makeSseResponse(
              [{ type: "start", messageId: "a" }, { type: "finish" }],
              "current",
            );
          }
          throw new Error("unexpected fixture request");
        }),
      });
      const chunks = await readAllChunks(
        await transport.sendMessages({
          trigger: "submit-message",
          chatId: "c",
          messages: [
            { id: "u", role: "user", parts: [{ type: "text", text: "hi" }] },
          ],
        }),
      );
      expect(chunks.some((c) => c.type === "finish")).toBe(true);
      expect([posts, snapshots, streams]).toEqual([1, 1, 1]);
    }));

  test("403 native same-proof replay denial recovers prior accepted exact user turn", async () =>
    inSelfhostMode(async () => {
      let posts = 0,
        snapshots = 0,
        streams = 0;
      const transport = new AbortableChatTransport<UIMessage>({
        api: "/api/chat",
        body: { sessionId: "s", chatId: "c" },
        fetch: asFetch(async (input, init) => {
          if (input === "/api/chat" && init?.method === "POST") {
            posts++;
            return new Response("Access denied", { status: 403 });
          }
          if (input === "/api/sessions/s/chats/c") {
            snapshots++;
            return Response.json({
              status: "running",
              isStreaming: true,
              chat: { activeStreamId: "current" },
              messages: [{ id: "u", role: "user" }],
            });
          }
          if (String(input).startsWith("/api/chat/c/stream")) {
            streams++;
            return makeSseResponse(
              [{ type: "start", messageId: "a" }, { type: "finish" }],
              "current",
            );
          }
          throw new Error("unexpected fixture request");
        }),
      });
      const chunks = await readAllChunks(
        await transport.sendMessages({
          trigger: "submit-message",
          chatId: "c",
          messages: [
            { id: "u", role: "user", parts: [{ type: "text", text: "hi" }] },
          ],
        }),
      );
      expect(chunks.some((c) => c.type === "finish")).toBe(true);
      expect([posts, snapshots, streams]).toEqual([1, 1, 1]);
    }));

  test("approval and question answers each dispatch exactly once; uncertainty is not mistaken for an old user receipt", async () =>
    inSelfhostMode(async () => {
      const user = {
        id: "u",
        role: "user",
        parts: [{ type: "text", text: "hi" }],
      } as UIMessage;
      for (const part of [
        {
          type: "tool-execute",
          toolCallId: "t1",
          state: "approval-responded",
          input: {},
          approval: { id: "a1", approved: true },
        },
        {
          type: "tool-ask_user_question",
          toolCallId: "t2",
          state: "output-available",
          input: {},
          output: { answer: "yes" },
        },
      ]) {
        const assistant = {
          id: "a",
          role: "assistant",
          parts: [part],
        } as UIMessage;
        let posts = 0,
          reads = 0;
        const transport = new AbortableChatTransport<UIMessage>({
          api: "/api/chat",
          body: { sessionId: "s", chatId: "c" },
          fetch: asFetch(async (input, init) => {
            if (input === "/api/chat" && init?.method === "POST") {
              posts++;
              const body = JSON.parse(String(init.body));
              expect(body.messages.at(-1).parts[0]).toEqual(part);
              expect(
                new Headers(init.headers).has(
                  "x-entry-local-selfhost-new-turn",
                ),
              ).toBe(false);
              if (posts === 1)
                return makeSseResponse([
                  { type: "start", messageId: "next" },
                  { type: "finish" },
                ]);
              throw new TypeError("unknown dispatch");
            }
            reads++;
            return Response.json({
              isStreaming: true,
              chat: { activeStreamId: "old" },
              messages: [user],
            });
          }),
        });
        const options = {
          trigger: "submit-message" as const,
          chatId: "c",
          messages: [user, assistant],
        };
        const chunks = await readAllChunks(
          await transport.sendMessages(options),
        );
        expect(chunks.some((c) => c.type === "finish")).toBe(true);
        await expect(
          transport.sendMessages(options).then(readAllChunks),
        ).rejects.toThrow("unknown dispatch");
        expect([posts, reads]).toEqual([2, 0]); // two explicit fixture calls, never automatic replay
      }
    }));

  test("verification failure and user stop after dispatched POST do not retry or attach", async () =>
    inSelfhostMode(async () => {
      let attempts = 0,
        reads = 0;
      const unavailable = new AbortableChatTransport<UIMessage>({
        api: "/api/chat",
        body: { sessionId: "s", chatId: "c" },
        fetch: asFetch(async (input, init) => {
          if (input === "/api/chat" && init?.method === "POST") {
            attempts++;
            throw new BotVerificationUnavailableError();
          }
          reads++;
          throw new Error("unexpected read");
        }),
      });
      const options = {
        trigger: "submit-message" as const,
        chatId: "c",
        messages: [
          {
            id: "u",
            role: "user",
            parts: [{ type: "text", text: "hi" }],
          } as UIMessage,
        ],
      };
      await expect(
        unavailable.sendMessages(options).then(readAllChunks),
      ).rejects.toBeInstanceOf(BotVerificationUnavailableError);
      expect([attempts, reads]).toEqual([1, 0]);
      let entered!: () => void;
      const dispatched = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const stopped = new AbortableChatTransport<UIMessage>({
        api: "/api/chat",
        body: { sessionId: "s", chatId: "c" },
        fetch: asFetch(async (input, init) => {
          if (input === "/api/chat" && init?.method === "POST") {
            attempts++;
            entered();
            await new Promise((_resolve, reject) => {
              init.signal?.addEventListener(
                "abort",
                () => reject(new DOMException("stopped", "AbortError")),
                { once: true },
              );
            });
          }
          reads++;
          throw new Error("unexpected read");
        }),
      });
      const consuming = stopped.sendMessages(options).then(readAllChunks);
      const observed = consuming.catch(() => undefined);
      await dispatched;
      stopped.abort();
      await observed;
      expect([attempts, reads]).toEqual([2, 0]); // failed preparation + stopped dispatch, no retries
    }));
});
