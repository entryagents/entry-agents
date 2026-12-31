import { describe, expect, test } from "bun:test";
import { Chat } from "@ai-sdk/react";
import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";
import type { WebAgentUIMessage } from "@/app/types";
import { shouldAutoSubmit } from "@/app/sessions/[sessionId]/chats/[chatId]/hooks/use-session-chat-runtime";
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

describe("advertised passive handoff identity", () => {
  test.each(["ordinary", "approval", "ask"] as const)(
    "actual pinned SDK %s preserves existing dispatch count and honest reader identity",
    async (mode) => {
      const humanResponse = mode !== "ordinary";
      const controller = new SingleFlightStreamController();
      let posts = 0;
      let reads = 0;
      let runId = "old";
      let handoff = false;
      let finishReceipt!: (accepted: boolean) => void;
      const receipt = new Promise<boolean>((resolve) => {
        finishReceipt = resolve;
      });
      const stream = (first: boolean) =>
        new ReadableStream<UIMessageChunk>({
          start(c) {
            const id = first ? "old-text" : "new-text";
            c.enqueue({ type: "start", messageId: "assistant" });
            c.enqueue({ type: "start-step" });
            c.enqueue({ type: "text-start", id });
            c.enqueue({ type: "text-delta", id, delta: first ? "old" : "new" });
            c.enqueue({ type: "text-end", id });
            if (first)
              c.enqueue({
                type: "data-segment-handoff",
                data: { nextRunId: "next" },
              });
            c.enqueue({ type: "finish", finishReason: "stop" });
            c.close();
          },
        });
      const transport: ChatTransport<UIMessage> = {
        sendMessages: async () => {
          posts++;
          return stream(true);
        },
        reconnectToStream: async () => {
          reads++;
          return stream(!humanResponse && reads === 1);
        },
      };
      const messages: UIMessage[] = [
        {
          id: "user",
          role: "user",
          parts: [{ type: "text", text: "fixture" }],
        },
        {
          id: "assistant",
          role: "assistant",
          parts: [
            { type: "step-start" },
            ...(mode === "ask"
              ? [
                  {
                    type: "tool-ask_user_question",
                    toolCallId: "tool-1",
                    state: "input-available",
                    input: { questions: [] },
                  } as UIMessage["parts"][number],
                ]
              : [
                  {
                    type: "tool-bash",
                    toolCallId: "tool-1",
                    state: "approval-requested",
                    input: { command: "echo fixture" },
                    approval: { id: "approval" },
                  } as UIMessage["parts"][number],
                ]),
          ],
        },
      ];
      const chat = new Chat<UIMessage>({
        id: "fixture",
        transport,
        ...(humanResponse
          ? {
              messages,
              sendAutomaticallyWhen: ({ messages }) =>
                shouldAutoSubmit({ messages: messages as WebAgentUIMessage[] }),
            }
          : {}),
        onData(data) {
          if (data.type === "data-segment-handoff") handoff = true;
        },
        onFinish() {
          if (!handoff) return;
          handoff = false;
          const previousRun = runId;
          queueMicrotask(() => {
            void controller
              .resumeAdvertisedHandoff({
                mayResume: () => runId === previousRun,
                assignNextRun: () => {
                  runId = "next";
                },
                resume: () => chat.resumeStream(),
              })
              .then(finishReceipt);
          });
        },
      });
      if (mode === "approval")
        await chat.addToolApprovalResponse({ id: "approval", approved: true });
      else if (mode === "ask")
        await chat.addToolOutput({
          tool: "ask_user_question",
          toolCallId: "tool-1",
          output: { answers: { fixture: "yes" } },
        });
      else
        await controller.runExclusive({
          kind: "resume",
          execute: () => chat.resumeStream(),
        });
      expect(await receipt).toBe(humanResponse);
      expect(posts).toBe(humanResponse ? 1 : 0);
      expect(reads).toBe(1);
      expect(runId).toBe(humanResponse ? "next" : "old");
      expect(controller.isActive()).toBe(false);
    },
  );

  test("stopped or superseded reader reservation never changes the observed run or opens a reader", async () => {
    for (const reason of ["stopped", "new-owner"]) {
      const controller = new SingleFlightStreamController();
      let runId = "old";
      let reads = 0;
      const previous = runId;
      let stopped = false;
      if (reason === "stopped") stopped = true;
      else runId = "new-owner";
      const before = runId;
      expect(
        await controller.resumeAdvertisedHandoff({
          mayResume: () => !stopped && runId === previous,
          assignNextRun: () => {
            runId = "advertised";
          },
          resume: async () => {
            reads++;
          },
        }),
      ).toBe(false);
      expect(runId).toBe(before);
      expect(reads).toBe(0);
      expect(controller.isActive()).toBe(false);
    }
  });
});
