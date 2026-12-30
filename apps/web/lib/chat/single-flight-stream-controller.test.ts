import { describe, expect, test } from "bun:test";
import { Chat } from "@ai-sdk/react";
import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";
import { SingleFlightStreamController } from "./single-flight-stream-controller";

describe("SingleFlightStreamController", () => {
  test("never allows concurrent streams across 100 mount-race simulations (useChat + useStreamRecovery + reactive timer)", async () => {
    for (let trial = 0; trial < 100; trial += 1) {
      const controller = new SingleFlightStreamController();
      let concurrent = 0;
      let maxConcurrent = 0;
      let executedCount = 0;

      const makeResumeAttempt = () =>
        controller.runExclusive({
          kind: "resume",
          forceReplace: false,
          execute: async () => {
            concurrent += 1;
            maxConcurrent = Math.max(maxConcurrent, concurrent);
            executedCount += 1;
            await new Promise((resolve) => setTimeout(resolve, 2));
            concurrent -= 1;
          },
        });

      // Simulate mount resume, immediate useStreamRecovery soft probe, and
      // reactive timer firing at the exact same tick
      const outcomes = await Promise.all([
        makeResumeAttempt(),
        makeResumeAttempt(),
        makeResumeAttempt(),
      ]);

      expect(maxConcurrent).toBe(1);
      expect(executedCount).toBe(1);
      expect(outcomes.filter((o) => o.ran)).toHaveLength(1);
      expect(controller.isActive()).toBe(false);
    }
  });

  test("forceReplace always waits for previous makeRequest finally block before starting replacement across 100 trials", async () => {
    for (let trial = 0; trial < 100; trial += 1) {
      const controller = new SingleFlightStreamController();
      const events: string[] = [];
      let activeAbort: (() => void) | null = null;
      const chatState: { status: "ready" | "streaming" } = { status: "ready" };

      const firstPromise = controller.runExclusive({
        kind: "resume",
        forceReplace: false,
        execute: async (gen) => {
          chatState.status = "streaming";
          events.push(`start:${gen}`);
          try {
            await new Promise<void>((resolve) => {
              activeAbort = resolve;
            });
          } finally {
            // Simulate AbstractChat.makeRequest's unconditional finally block
            await new Promise((resolve) => setTimeout(resolve, 1));
            const suppressed = controller.isSuppressedGeneration(gen);
            if (!suppressed) {
              chatState.status = "ready";
            }
            events.push(`finally:${gen}:suppressed=${suppressed}`);
          }
        },
      });

      // Ensure stream 1 is active
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(controller.isActive()).toBe(true);

      const secondPromise = controller.runExclusive({
        kind: "resume",
        forceReplace: true,
        abortPrevious: () => {
          activeAbort?.();
        },
        execute: async (gen) => {
          chatState.status = "streaming";
          events.push(`start:${gen}`);
          await new Promise((resolve) => setTimeout(resolve, 1));
          events.push(`done:${gen}`);
        },
      });

      await Promise.all([firstPromise, secondPromise]);

      // Invariant: stream 1's finally MUST complete strictly BEFORE stream 2 starts,
      // and stream 1's finish MUST be suppressed so status never regresses.
      expect(events).toEqual([
        "start:1",
        "finally:1:suppressed=true",
        "start:2",
        "done:2",
      ]);
      expect(chatState.status).toBe("streaming");
      expect(controller.isActive()).toBe(false);
    }
  });
});

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, resolve: release };
}

describe("generation-fenced continuation", () => {
  test("actual SDK successor attaches after the previous finish settles", async () => {
    const controller = new SingleFlightStreamController();
    let opens = 0;
    let afterHandoff: Promise<boolean> | undefined;
    let hasHandoff = false;
    const transport: ChatTransport<UIMessage> = {
      sendMessages: async () => {
        throw new Error("Unexpected inference POST");
      },
      reconnectToStream: async () => {
        const first = ++opens === 1;
        const id = first ? "old-part" : "next-part";
        return new ReadableStream<UIMessageChunk>({
          start(stream) {
            stream.enqueue({ type: "start", messageId: "assistant" });
            stream.enqueue({ type: "text-start", id });
            stream.enqueue({
              type: "text-delta",
              id,
              delta: first ? "old" : "new",
            });
            stream.enqueue({ type: "text-end", id });
            if (first) {
              stream.enqueue({
                type: "data-segment-handoff",
                data: { nextRunId: "next" },
              });
            }
            stream.enqueue({ type: "finish", finishReason: "stop" });
            stream.close();
          },
        });
      },
    };
    const chat = new Chat<UIMessage>({
      id: "fixture",
      transport,
      onData(data) {
        if (data.type === "data-segment-handoff") hasHandoff = true;
      },
      onFinish() {
        if (!hasHandoff) return;
        hasHandoff = false;
        afterHandoff = controller.afterGenerationSettles(
          controller.getGeneration(),
          async () => {
            await controller.runExclusive({
              kind: "resume",
              execute: () => chat.resumeStream(),
            });
          },
        );
      },
    });
    await controller.runExclusive({
      kind: "resume",
      execute: () => chat.resumeStream(),
    });
    expect(await afterHandoff).toBe(true);
    expect(opens).toBe(2);
    expect(chat.status).toBe("ready");
    expect(controller.isActive()).toBe(false);
    const text = chat.messages.flatMap((message) =>
      message.parts.flatMap((part) =>
        part.type === "text" ? [part.text] : [],
      ),
    );
    expect(text).toEqual(["old", "new"]);
    expect(chat.messages).toHaveLength(1);
  });

  test("synchronous executor throw releases the lock", async () => {
    const controller = new SingleFlightStreamController();
    await expect(
      controller.runExclusive({
        kind: "resume",
        execute: () => {
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("boom");
    expect(controller.isActive()).toBe(false);
    expect(
      await controller.runExclusive({ kind: "resume", execute: async () => 1 }),
    ).toEqual({ ran: true, value: 1 });
  });

  test("competing force replacements never overlap", async () => {
    for (let trial = 0; trial < 100; trial++) {
      const controller = new SingleFlightStreamController();
      const old = deferred();
      const replacement = deferred();
      let active = 0;
      let maxActive = 0;
      let aborts = 0;
      const execute = async (gate: Promise<void>) => {
        maxActive = Math.max(maxActive, ++active);
        try {
          await gate;
        } finally {
          active--;
        }
      };
      const first = controller.runExclusive({
        kind: "resume",
        execute: () => execute(old.promise),
      });
      await Promise.resolve();
      const force = () =>
        controller.runExclusive({
          kind: "resume",
          forceReplace: true,
          abortPrevious: () => {
            aborts++;
            old.resolve();
          },
          execute: () => execute(replacement.promise),
        });
      const second = force();
      const third = force();
      expect(await third).toEqual({ ran: false });
      replacement.resolve();
      expect((await second).ran).toBe(true);
      await first;
      expect(maxActive).toBe(1);
      expect(aborts).toBe(1);
      expect(controller.isActive()).toBe(false);
    }
  });

  test("timed-out reader and late abort retain reservation until both settle", async () => {
    const controller = new SingleFlightStreamController();
    const old = deferred();
    const abort = deferred();
    const first = controller.runExclusive({
      kind: "resume",
      execute: () => old.promise,
    });
    let replacementStarts = 0;
    const force = () =>
      controller.runExclusive({
        kind: "resume",
        forceReplace: true,
        settleTimeoutMs: 5,
        abortPrevious: () => abort.promise,
        execute: async () => {
          replacementStarts++;
        },
      });
    expect(await force()).toEqual({ ran: false });
    expect(controller.isActive()).toBe(true);
    expect(await force()).toEqual({ ran: false });
    old.resolve();
    await first;
    expect(controller.isActive()).toBe(true);
    expect(await force()).toEqual({ ran: false });
    expect(replacementStarts).toBe(0);
    abort.resolve();
    // Allow both promises and the reservation release to settle.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(controller.isActive()).toBe(false);
    expect((await force()).ran).toBe(true);
    expect(replacementStarts).toBe(1);
  });

  test("a generation has at most one successor, and a replacement suppresses deferred handoff", async () => {
    const controller = new SingleFlightStreamController();
    let starts = 0;
    const after: Promise<boolean>[] = [];
    await controller.runExclusive({
      kind: "resume",
      execute: async (gen) => {
        const handoff = () =>
          controller.afterGenerationSettles(gen, async () => {
            await controller.runExclusive({
              kind: "resume",
              execute: async () => {
                starts++;
              },
            });
          });
        after.push(handoff(), handoff());
      },
    });
    expect((await Promise.all(after)).filter(Boolean)).toHaveLength(1);
    expect(starts).toBe(1);
    const gate = deferred();
    let suppressed: Promise<boolean> | undefined;
    const original = controller.runExclusive({
      kind: "resume",
      execute: async (gen) => {
        suppressed = controller.afterGenerationSettles(gen, () => {
          starts++;
        });
        await gate.promise;
      },
    });
    await Promise.resolve();
    await controller.runExclusive({
      kind: "resume",
      forceReplace: true,
      abortPrevious: () => gate.resolve(),
      execute: async () => {
        starts++;
      },
    });
    await original;
    expect(await suppressed).toBe(false);
    expect(starts).toBe(2);
  });
});
