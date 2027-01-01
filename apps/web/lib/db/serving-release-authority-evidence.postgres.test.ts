/** Negative evidence: the actual application receipt does not certify
 * current serving release. No controller, mapping, reserve or SDK effect
 * is introduced by this fixture. Only a fresh disposable local database. */
import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { admitQueuedPrompt } from "./queue-continuity";
import {
  admitStagedQueueIngressFoundation,
  applyIngressFoundation,
  enrollIngressFoundation,
  prepareStagedQueueIngressFoundation,
} from "./ingress-attempt-foundation";
import { readQueueMaterializationV2 } from "./queued-materialization-v2";
import * as schema from "./schema";
import type { Attempt } from "@/lib/chat/continuity-eval/ingress-attempt-contract";
import {
  deriveIngressReleaseWitness,
  matchesIngressReleaseWitness,
} from "@/lib/chat/continuity-eval/ingress-release-binding";
import type { QueuedPrompt } from "@/lib/chat/queue-mutations";

const raw = process.env.QUEUE_CONTINUITY_TEST_PORT;
const port = raw && /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
const migrations = join(dirname(fileURLToPath(import.meta.url)), "migrations");

test.skipIf(!(port > 0 && port <= 65_535))(
  "actual V2 materialization and single prepared attempt do not select a current serving release",
  async () => {
    const database =
      "entry_serving_fixture_" + crypto.randomUUID().replaceAll("-", "");
    const opts = {
      host: "127.0.0.1",
      port,
      user: process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres",
      connect_timeout: 3,
      max: 2,
      onnotice: () => {},
    };
    const admin = postgres({ ...opts, database: "postgres" });
    let observer: ReturnType<typeof postgres> | undefined;
    let created = false;
    const oldPilot = process.env.ENTRY_CONTINUITY_SHADOW_USER_ID;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      const sql = postgres({ ...opts, database });
      observer = sql;
      const db = drizzle(sql, { schema });
      for (const name of (await readdir(migrations))
        .filter(
          (n) =>
            /^\d{4}_.*\.sql$/.test(n) &&
            (Number(n.slice(0, 4)) <= 106 || n === "0119_ordinary_mesmero.sql"),
        )
        .sort()) {
        for (const statement of (
          await readFile(join(migrations, name), "utf8")
        ).split("--> statement-breakpoint")) {
          if (statement.trim()) await sql.unsafe(statement);
        }
      }
      const own = {
        userId: "fixture-owner",
        sessionId: "fixture-session",
        chatId: "fixture-chat",
      };
      await sql`insert into users(id,username,plan) values (${own.userId},'owner','builder_monthly')`;
      await sql`insert into sessions(id,user_id,title) values (${own.sessionId},${own.userId},'Fixture')`;
      await sql`insert into chats(id,session_id,title,status) values (${own.chatId},${own.sessionId},'Fixture','idle')`;
      process.env.ENTRY_CONTINUITY_SHADOW_USER_ID = own.userId;
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db }));
      const { dequeueQueuedPromptWithAdmission: dequeue } =
        await import("@/app/workflows/chat-post-finish");
      const enrolled = await enrollIngressFoundation(db, {
        chatId: own.chatId,
        sessionId: own.sessionId,
        tenantId: own.userId,
      });
      expect(enrolled.kind).toBe("ready");
      if (enrolled.kind !== "ready")
        throw new Error("fixture enrollment refused");
      const prompt: QueuedPrompt = {
        id: "fixture-queue-message",
        text: "Synthetic independent turn",
        payload: { text: "Synthetic independent turn" },
        modelId: "fixture-model",
        reasoningEffort: "low",
        createdAt: "2026-01-01T00:00:00Z",
      };
      expect(
        await admitQueuedPrompt(db, {
          ...own,
          prompt,
          clientSuppliedId: true,
          shadowEnabled: true,
          ingressFence: true,
        }),
      ).toMatchObject({ kind: "accepted" });
      const materialized = await dequeue(own.chatId, {
        ...own,
        kind: "interactive",
        stagedMaterializationV2: {
          ownershipEpoch: enrolled.scope.ownershipEpoch,
          expectedRevision: 0,
          expectedMessageId: prompt.id,
        },
      });
      const receipt = materialized.stagedMaterializationReceipt!;
      expect(receipt).toMatchObject({
        version: 2,
        userMessageId: prompt.id,
        generation: "2",
      });
      const message = {
        id: prompt.id,
        role: "user" as const,
        parts: [{ type: "text" as const, text: prompt.text }],
      };
      expect(
        await readQueueMaterializationV2(
          db,
          { ...own, ownershipEpoch: enrolled.scope.ownershipEpoch },
          message,
          prompt.modelId ?? null,
          prompt.reasoningEffort ?? null,
        ),
      ).toEqual(receipt);
      const paid = {
        allowed: true,
        plan: "builder_monthly" as const,
        isAdmin: false,
      };
      const command = {
        type: "admit" as const,
        scope: enrolled.scope,
        expectedRevision: 0,
        attemptId: "fixture-attempt",
        commandId: "fixture-command",
        userMessageId: prompt.id,
        payloadHash: receipt.digest,
        mode: "new" as const,
      };
      expect(
        await admitStagedQueueIngressFoundation(db, command, paid, {
          message,
          modelId: prompt.modelId ?? null,
          reasoningEffort: prompt.reasoningEffort ?? null,
          generation: receipt.generation,
        }),
      ).toMatchObject({ outcome: "accepted", revision: 1 });
      const readAttempt = async () =>
        (
          await db
            .select()
            .from(schema.chatIngressAttempts)
            .where(eq(schema.chatIngressAttempts.chatId, own.chatId))
        )[0]!;
      expect(await readAttempt()).toMatchObject({
        userMessageId: prompt.id,
        payloadHash: receipt.digest,
        status: "pending",
        reservationId: null,
        runId: null,
        gateId: null,
      });
      expect(
        await prepareStagedQueueIngressFoundation(
          db,
          {
            type: "prepare",
            scope: enrolled.scope,
            expectedRevision: 1,
            attemptId: command.attemptId,
          },
          paid,
          {
            message,
            modelId: prompt.modelId ?? null,
            reasoningEffort: prompt.reasoningEffort ?? null,
            generation: receipt.generation,
            commandId: command.commandId,
            payloadHash: receipt.digest,
          },
        ),
      ).toMatchObject({ outcome: "prepared", revision: 2 });
      const saved = await readAttempt();
      expect(saved).toMatchObject({
        userMessageId: prompt.id,
        payloadHash: receipt.digest,
        status: "prepared",
        prepared: true,
        reservationId: null,
        runId: null,
        gateId: null,
      });
      const attempt: Attempt = {
        scope: enrolled.scope,
        id: saved.attemptId,
        commandId: saved.commandId,
        userMessageId: saved.userMessageId,
        payloadHash: saved.payloadHash,
        mode: saved.mode,
        status: saved.status,
        reservationId: saved.reservationId,
        protocol: null,
        dispatchCount: 0,
        hookRecoveryInvalidated: saved.hookRecoveryInvalidated,
        runId: saved.runId,
        gateId: saved.gateId,
        prepared: saved.prepared,
      };
      // For the same actual DB attempt and true immutable origin, either
      // release SHA gives an internally consistent mathematical witness.
      // The checksum algorithm authenticates neither and cannot pick one.
      const reservations: string[] = [];
      for (const sha of ["a".repeat(40), "b".repeat(40)]) {
        const release = deriveIngressReleaseWitness({
          scope: attempt.scope,
          attemptId: attempt.id,
          commandId: attempt.commandId,
          userMessageId: attempt.userMessageId,
          payloadHash: attempt.payloadHash,
          mode: attempt.mode,
          releaseSha: sha,
          deploymentId: "entry-" + sha,
        })!;
        expect(release).not.toBeNull();
        expect(
          matchesIngressReleaseWitness(
            release,
            attempt.scope,
            attempt,
            release.reservationId,
          ),
        ).toBe(true);
        reservations.push(release.reservationId);
        // Matching candidate digest is not a persisted reservation or
        // authorization. The existing direct reservation path refuses
        // even this exact prepared queue-origin attempt.
        expect(
          await applyIngressFoundation(
            db,
            {
              type: "reserve_dispatch",
              scope: attempt.scope,
              attemptId: attempt.id,
              expectedRevision: 2,
              reservationId: release.reservationId,
            },
            paid,
            release,
          ),
        ).toMatchObject({ outcome: "conflict", revision: 2 });
        expect(await readAttempt()).toEqual(saved);
      }
      expect(reservations[0]).not.toBe(reservations[1]);
      expect(
        (
          await sql`select revision::text from chat_ingress_attempt_heads where chat_id=${own.chatId}`
        )[0],
      ).toEqual({ revision: "2" });
    } finally {
      if (oldPilot === undefined)
        delete process.env.ENTRY_CONTINUITY_SHADOW_USER_ID;
      else process.env.ENTRY_CONTINUITY_SHADOW_USER_ID = oldPilot;
      await observer?.end();
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end();
    }
  },
  30_000,
);
