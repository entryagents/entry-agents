import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createWorld, migrateDatabase } from "@workflow/world-postgres";
import { setWorld } from "workflow/runtime";
import * as sdk from "workflow/api";
import { WorkflowWorldError } from "workflow/errors";
import type { WebAgentUIMessage } from "@/app/types";
import * as schema from "./schema";

const raw = process.env.QUEUE_CONTINUITY_TEST_PORT;
const port = raw && /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
test.skipIf(!(port > 0 && port <= 65535))(
  "actual pinned SDK and local Postgres World: segment intent gates start and successor admission",
  async () => {
    const name = crypto.randomUUID().replaceAll("-", "");
    const appName = "entry_segment_app_" + name;
    const worldName = "entry_segment_world_" + name;
    const opts = {
      host: "127.0.0.1",
      port,
      user: process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres",
      max: 8,
      connect_timeout: 3,
      idle_timeout: 0,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    const clients: ReturnType<typeof postgres>[] = [];
    const created: string[] = [];
    const originalFetch = globalThis.fetch;
    let world: ReturnType<typeof createWorld> | undefined;
    try {
      for (const database of [appName, worldName]) {
        await admin`create database ${admin(database)}`;
        created.push(database);
      }
      const driver = postgres({ ...opts, database: appName }),
        observer = postgres({ ...opts, database: appName }),
        vendor = postgres({ ...opts, database: worldName });
      clients.push(driver, observer, vendor);
      for (const file of (
        await readdir(join(import.meta.dirname, "migrations"))
      )
        .filter((n) => /^\d{4}_.*\.sql$/.test(n))
        .sort()) {
        for (const stmt of (
          await readFile(join(import.meta.dirname, "migrations", file), "utf8")
        ).split("--> statement-breakpoint"))
          if (stmt.trim()) await observer.unsafe(stmt);
      }
      const vendorUrl =
        "postgresql://" +
        encodeURIComponent(opts.user) +
        "@127.0.0.1:" +
        port +
        "/" +
        worldName;
      expect((await migrateDatabase(vendorUrl)).applied.length).toBe(39);
      world = createWorld({
        connectionString: vendorUrl,
        deploymentId: "entry-" + "a".repeat(40),
        jobPrefix: "entry_segment_fixture_",
        skipWorkers: true,
        queueConcurrency: 1,
        encryptionKeys: [
          { id: "fixture", from: 0, key: new Uint8Array(32).fill(7) },
        ],
      });
      await world.start();
      setWorld(world);
      const actualWorld = world,
        realStart = sdk.start;
      let loseReservationAck = false;
      let loseBindAck = false;
      const app = drizzle(driver, { schema }),
        baseTx = app.transaction.bind(app);
      const adapter = Object.assign(app, {
        transaction: async <T>(
          callback: Parameters<typeof app.transaction<T>>[0],
          config?: Parameters<typeof app.transaction<T>>[1],
        ) => {
          const result = await baseTx(callback, config);
          if (loseReservationAck) {
            const [row] =
              await observer`select state from chat_segment_handoff_intents where source_run_id='origin-reservation'`;
            if (row) {
              loseReservationAck = false;
              throw new Error("synthetic app marker acknowledgement lost");
            }
          }
          if (loseBindAck) {
            const [row] =
              await observer`select state from chat_segment_handoff_intents where source_run_id='origin-bind'`;
            if (row?.state === "bound") {
              loseBindAck = false;
              throw new Error("synthetic bind commit acknowledgement lost");
            }
          }
          return result;
        },
      });
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db: adapter }));
      mock.module("@/lib/chat/segment-handoff-gate", () => ({
        durableSegmentHandoffEnabled: () => true,
      }));
      const ledger = await import("@/lib/billing/credit-ledger");
      const releaseEvents: string[] = [];
      mock.module("@/lib/billing/credit-ledger", () => ({
        ...ledger,
        releaseUserBillingTurn: async (_user: string, runId: string) => {
          releaseEvents.push(runId);
        },
      }));
      const { verifySegmentSuccessorAdmission, segmentLaunchDigest } =
        await import("./segment-handoff-intent");
      let eventCommitAttempts = 0;
      let startCalls = 0;
      let startMode: "normal" | "lost" | "never" | "wrong" | "world-ack" =
        "normal";
      let lastChild: string | undefined;
      let lastArgs: Record<string, unknown> | undefined;
      const startedIds: string[] = [];
      mock.module("workflow/api", () => ({
        ...sdk,
        start: async (
          _workflow: unknown,
          args: unknown[],
          options: Record<string, unknown>,
        ) => {
          startCalls++;
          if (startMode === "never")
            throw new Error("synthetic start transport unavailable");
          lastArgs = args[0] as Record<string, unknown>;
          const hook = options.hook as {
            token: string;
            minRetention: "7d";
            metadata: Record<string, unknown>;
          };
          expect(hook.minRetention).toBe("7d");
          const selectedWorld =
            startMode === "world-ack"
              ? {
                  ...actualWorld,
                  events: {
                    ...actualWorld.events,
                    create: async (
                      ...eventArgs: Parameters<typeof actualWorld.events.create>
                    ) => {
                      eventCommitAttempts++;
                      const event = await actualWorld.events.create(
                        ...eventArgs,
                      );
                      if (eventCommitAttempts === 1)
                        throw new WorkflowWorldError(
                          "synthetic committed world acknowledgement lost",
                          { status: 503 },
                        );
                      return event;
                    },
                  },
                }
              : actualWorld;
          const run = await realStart(
            { workflowId: "workflow//fixture//segment" },
            args,
            {
              world: selectedWorld,
              runtime: "node",
              attributes: options.attributes as Record<string, string>,
              hook:
                startMode === "wrong"
                  ? {
                      ...hook,
                      metadata: {
                        ...hook.metadata,
                        launchDigest: "f".repeat(64),
                      },
                    }
                  : hook,
            },
          );
          lastChild = run.runId;
          startedIds.push(run.runId);
          // Actual SDK run admitted, but app binding has not yet occurred. No
          // history/model permission from the new run ID or token.
          expect(
            await verifySegmentSuccessorAdmission({
              userId: String(lastArgs.userId),
              sessionId: String(lastArgs.sessionId),
              chatId: String(lastArgs.chatId),
              assistantId: String(lastArgs.assistantId),
              workflowRunId: run.runId,
              sourceRunId: String(lastArgs.previousWorkflowRunId),
              intentId: String(lastArgs.segmentHandoffIntentId),
              nextStepOffset: Number(lastArgs.stepOffset),
              launchDigest: segmentLaunchDigest(
                Object.fromEntries(
                  Object.entries(lastArgs).filter(
                    ([k]) => k !== "segmentHandoffIntentId",
                  ),
                ),
              ),
            }),
          ).toBe("waiting");
          if (startMode === "lost")
            throw new Error("synthetic application start acknowledgement lost");
          return run;
        },
      }));
      globalThis.fetch = Object.assign(
        async () => {
          throw new Error("no provider/network requests");
        },
        { preconnect: () => {} },
      );
      const { continueAgentWorkflowSegmentStep, claimActiveStream } =
        await import("@/app/workflows/chat-post-finish");
      await observer`insert into users(id,username) values('owner','owner')`;
      for (const label of [
        "lost",
        "never",
        "wrong",
        "world",
        "reservation",
        "bind",
        "race",
      ]) {
        await observer`insert into sessions(id,user_id,title) values(${"session-" + label},'owner','fixture')`;
        await observer`insert into chats(id,session_id,title,active_stream_id,status,active_assistant_identity)
      values(${"chat-" + label},${"session-" + label},'fixture',${"origin-" + label},'running',
      ${JSON.stringify({ workflowRunId: "origin-" + label, assistantMessageId: "assistant-" + label })}::jsonb)`;
      }
      const options = (label: string) => {
        const pendingAssistantResponse: WebAgentUIMessage = {
          id: "assistant-" + label,
          role: "assistant",
          parts: [{ type: "text", text: "Synthetic checkpoint" }],
          metadata: { turnDurationMs: 10 },
        };
        return {
          chatId: "chat-" + label,
          sessionId: "session-" + label,
          userId: "owner",
          currentWorkflowRunId: "origin-" + label,
          assistantId: pendingAssistantResponse.id,
          pendingAssistantResponse,
          requestUrl: "https://fixture.invalid",
          authSession: null,
          turnStartedAt: 1,
          nextStepOffset: 1,
        };
      };
      startMode = "lost";
      const recovered = await continueAgentWorkflowSegmentStep(options("lost"));
      expect(recovered).toEqual({ continued: true, nextRunId: lastChild });
      const originalChild = lastChild!;
      expect(startCalls).toBe(1);
      const [bound] =
        await observer`select * from chat_segment_handoff_intents where source_run_id='origin-lost'`;
      expect(bound.state).toBe("bound");
      expect(bound.successor_run_id).toBe(originalChild);
      expect(
        await verifySegmentSuccessorAdmission({
          userId: "owner",
          sessionId: "session-lost",
          chatId: "chat-lost",
          assistantId: "assistant-lost",
          workflowRunId: originalChild,
          sourceRunId: "origin-lost",
          intentId: bound.intent_id,
          nextStepOffset: 1,
          launchDigest: bound.launch_digest,
        }),
      ).toBe("admitted");
      expect(
        await verifySegmentSuccessorAdmission({
          userId: "owner",
          sessionId: "session-lost",
          chatId: "chat-lost",
          assistantId: "assistant-lost",
          workflowRunId: "wrong-run",
          sourceRunId: "origin-lost",
          intentId: bound.intent_id,
          nextStepOffset: 1,
          launchDigest: bound.launch_digest,
        }),
      ).toBe("denied");
      expect(await continueAgentWorkflowSegmentStep(options("lost"))).toEqual(
        recovered,
      );
      expect(startCalls).toBe(1);
      expect(
        await continueAgentWorkflowSegmentStep({
          ...options("lost"),
          nextStepOffset: 2,
        }),
      ).toEqual({ continued: false, handoffUnconfirmed: true });
      expect(startCalls).toBe(1);
      expect(
        await verifySegmentSuccessorAdmission({
          userId: "owner",
          sessionId: "session-lost",
          chatId: "chat-lost",
          assistantId: "assistant-lost",
          workflowRunId: originalChild,
          sourceRunId: "origin-lost",
          intentId: bound.intent_id,
          nextStepOffset: 1,
          launchDigest: "f".repeat(64),
        }),
      ).toBe("denied");
      const stagedClaim = {
        userId: "owner",
        sessionId: "session-lost",
        assistantId: "assistant-lost",
        sourceRunId: "origin-lost",
        intentId: bound.intent_id,
        nextStepOffset: 1,
        launchDigest: bound.launch_digest,
      };
      expect(
        await claimActiveStream(
          "chat-lost",
          originalChild,
          undefined,
          "assistant-lost",
          "origin-lost",
          null,
          stagedClaim,
        ),
      ).toBe("claimed");
      await observer`update chats set active_stream_id=null,status='completed' where id='chat-lost'`;
      expect(
        await claimActiveStream(
          "chat-lost",
          originalChild,
          undefined,
          "assistant-lost",
          "origin-lost",
          null,
          stagedClaim,
        ),
      ).toBe("conflict");
      expect(
        (
          await observer`select active_stream_id from chats where id='chat-lost'`
        )[0].active_stream_id,
      ).toBeNull();
      // The retained token still identifies the same run after actual SDK
      // cancellation, preventing duplicate launch after terminal.
      await sdk.getRun(originalChild).cancel();
      expect(await sdk.getRun(originalChild).status).toBe("cancelled");
      expect((await sdk.getHookByToken(bound.hook_token)).runId).toBe(
        originalChild,
      );
      // SDK atomic retained hook itself forbids a second run even if mistakenly
      // attempted. Never use a HookConflictError candidate as authority.
      await expect(
        realStart({ workflowId: "workflow//fixture//segment" }, [{}], {
          world: actualWorld,
          runtime: "node",
          hook: {
            token: bound.hook_token,
            minRetention: "7d",
            metadata: { invalid: true },
          },
        }),
      ).rejects.toThrow();
      expect(
        (await vendor`select count(*)::int n from workflow.workflow_runs`)[0].n,
      ).toBe(1);
      startMode = "never";
      expect(await continueAgentWorkflowSegmentStep(options("never"))).toEqual({
        continued: false,
        handoffUnconfirmed: true,
      });
      expect(await continueAgentWorkflowSegmentStep(options("never"))).toEqual({
        continued: false,
        handoffUnconfirmed: true,
      });
      expect(startCalls).toBe(2);
      startMode = "wrong";
      expect(await continueAgentWorkflowSegmentStep(options("wrong"))).toEqual({
        continued: false,
        handoffUnconfirmed: true,
      });
      expect(await continueAgentWorkflowSegmentStep(options("wrong"))).toEqual({
        continued: false,
        handoffUnconfirmed: true,
      });
      expect(startCalls).toBe(3);
      startMode = "world-ack";
      expect(await continueAgentWorkflowSegmentStep(options("world"))).toEqual({
        continued: true,
        nextRunId: lastChild,
      });
      expect(eventCommitAttempts).toBeGreaterThanOrEqual(2);
      expect(startCalls).toBe(4);
      const [count] =
        await vendor`select count(*)::int n from workflow.workflow_runs`;
      expect(count.n).toBe(3);
      loseReservationAck = true;
      expect(
        await continueAgentWorkflowSegmentStep(options("reservation")),
      ).toEqual({ continued: false, handoffUnconfirmed: true });
      expect(
        await continueAgentWorkflowSegmentStep(options("reservation")),
      ).toEqual({ continued: false, handoffUnconfirmed: true });
      expect(startCalls).toBe(4);
      expect(releaseEvents).toEqual([
        "origin-lost",
        "origin-never",
        "origin-wrong",
        "origin-world",
      ]);
      startMode = "normal";
      loseBindAck = true;
      expect(await continueAgentWorkflowSegmentStep(options("bind"))).toEqual({
        continued: true,
        nextRunId: lastChild,
      });
      const bindChild = lastChild!;
      expect(await continueAgentWorkflowSegmentStep(options("bind"))).toEqual({
        continued: true,
        nextRunId: bindChild,
      });
      expect(startCalls).toBe(5);
      const raced = await Promise.all(
        Array.from({ length: 20 }, () =>
          continueAgentWorkflowSegmentStep(options("race")),
        ),
      );
      expect(raced.some((result) => result.continued)).toBe(true);
      expect(startCalls).toBe(6);
      expect(
        (await vendor`select count(*)::int n from workflow.workflow_runs`)[0].n,
      ).toBe(5);
      expect(releaseEvents.filter((x) => x === "origin-race")).toHaveLength(1);
      const unresolved =
        await observer`select source_run_id,state,successor_run_id from chat_segment_handoff_intents where state='starting' order by source_run_id`;
      expect(unresolved.map((r) => r.source_run_id)).toEqual([
        "origin-never",
        "origin-reservation",
        "origin-wrong",
      ]);
      expect(unresolved.every((r) => !r.successor_run_id)).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      await world?.close?.();
      await Promise.allSettled(clients.map((c) => c.end({ timeout: 2 })));
      for (const database of created)
        await admin`drop database ${admin(database)} with (force)`;
      await admin.end({ timeout: 2 });
    }
  },
  90000,
);
