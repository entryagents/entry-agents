import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../db/schema";
import type { AutoDecisionObservation } from "./auto-observation";
import { makeShadowState } from "./snap-decision";

const rawPort = process.env.QUEUE_CONTINUITY_TEST_PORT;
const port = rawPort && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
const migrations = join(
  dirname(fileURLToPath(import.meta.url)),
  "../db/migrations",
);

test.skipIf(port < 1 || port > 65535)(
  "real PostgreSQL admitted Auto observation, owner scoping, idempotency and retention",
  async () => {
    const database = `entry_auto_${crypto.randomUUID().replaceAll("-", "")}`;
    const config = {
      host: "127.0.0.1",
      port,
      user: process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres",
      max: 6,
      connect_timeout: 3,
    };
    const admin = postgres({ ...config, database: "postgres" });
    const prior = process.env.ENTRY_AUTO_OBSERVATION_ENABLED;
    let client: ReturnType<typeof postgres> | undefined;
    let created = false;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      client = postgres({ ...config, database });
      for (const file of (await readdir(migrations))
        .filter(
          (n) => /^\d{4}_.*\.sql$/.test(n) && Number(n.slice(0, 4)) <= 112,
        )
        .sort()) {
        for (const statement of (
          await readFile(join(migrations, file), "utf8")
        ).split("--> statement-breakpoint")) {
          if (statement.trim()) await client.unsafe(statement);
        }
      }
      const db = drizzle(client, { schema });
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db }));
      const { recordAutoDecisionObservation, pruneExpiredAutoDecisions } =
        await import("./auto-observation-store");
      for (const id of ["owner", "other"]) {
        await client`insert into users (id, username) values (${id},${id})`;
        await client`insert into sessions (id,user_id,title) values (${id + "-session"},${id},'fixture')`;
        await client`insert into chats (id,session_id,title,status,active_stream_id,active_assistant_identity) values (${id + "-chat"},${id + "-session"},'fixture','running',${id + "-run"},${JSON.stringify({ workflowRunId: id + "-run", assistantMessageId: id + "-assistant" })}::jsonb)`;
        await client`insert into chat_messages (id,chat_id,role,parts) values (${id + "-message"},${id + "-chat"},'user','[]'::jsonb),(${id + "-assistant"},${id + "-chat"},'assistant','[]'::jsonb)`;
      }
      const observation: AutoDecisionObservation = {
        version: 1,
        source: "legacy-auto",
        snapStatus: "not_dispatched",
        features: makeShadowState({
          prompt: "Implement secret@example.invalid",
          balanceCents: 321,
          windows: { fiveHour: [40, 100], weekly: [25, 100], cycle: [10, 100] },
        }),
        classifier: "local",
        role: "planner",
        reason: "step-0-planner",
        proposedModelId: "fixture/planner",
        admittedModelId: "fixture/planner",
        fallback: false,
        windowRestricted: true,
      };
      const input = {
        userId: "owner",
        sessionId: "owner-session",
        chatId: "owner-chat",
        userMessageId: "owner-message",
        assistantMessageId: "owner-assistant",
        workflowRunId: "owner-run",
        observation,
      };
      delete process.env.ENTRY_AUTO_OBSERVATION_ENABLED;
      expect(await recordAutoDecisionObservation(input)).toBe(false);
      process.env.ENTRY_AUTO_OBSERVATION_ENABLED = "1";
      for (const different of [
        { userId: "other" },
        { sessionId: "other-session" },
        { chatId: "other-chat" },
        { userMessageId: "other-message" },
        { userMessageId: "owner-assistant" },
        { assistantMessageId: "other-assistant" },
        { workflowRunId: "other-run" },
      ])
        expect(
          await recordAutoDecisionObservation({ ...input, ...different }),
        ).toBe(false);
      expect(
        await recordAutoDecisionObservation({
          ...input,
          observation: { ...observation, admittedModelId: "invalid\n" },
        }),
      ).toBe(false);
      const attempted = await Promise.all(
        Array.from({ length: 20 }, () =>
          recordAutoDecisionObservation({
            ...input,
            observation: {
              ...observation,
              rawPrompt: "NEVER-STORE-SECRET",
              features: {
                ...observation.features,
                rawPrompt: "NEVER-STORE-SECRET",
              },
            } as AutoDecisionObservation,
          }),
        ),
      );
      expect(attempted.filter(Boolean)).toHaveLength(1);
      const rows = await client`select * from auto_decision_observations`;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.observation).toEqual(observation);
      expect(rows[0]?.training_eligible).toBe(false);
      expect(JSON.stringify(rows)).not.toContain("NEVER-STORE-SECRET");
      expect(JSON.stringify(rows)).not.toContain("secret@example.invalid");
      expect(JSON.stringify(rows[0]?.observation)).not.toContain("321");
      expect(rows[0]?.observation.features.budget).toEqual({
        balanceBand: "1_to_5",
        fiveHourRemainingPercent: 50,
        weeklyRemainingPercent: 75,
        cycleRemainingPercent: 75,
      });
      expect(
        await recordAutoDecisionObservation({
          ...input,
          observation: { ...observation, admittedModelId: "fixture/other" },
        }),
      ).toBe(false);
      expect(
        (await client`select observation from auto_decision_observations`)[0]
          ?.observation,
      ).toEqual(observation);
      // The actual table cannot be marked training eligible in this release.
      let rejected = false;
      try {
        await client`update auto_decision_observations set training_eligible = true`;
      } catch {
        rejected = true;
      }
      expect(rejected).toBe(true);
      // Failed write rolls back the owner lock and cannot reserve this turn.
      const otherInput = {
        userId: "other",
        sessionId: "other-session",
        chatId: "other-chat",
        userMessageId: "other-message",
        assistantMessageId: "other-assistant",
        workflowRunId: "other-run",
        observation,
      };
      await client`alter table auto_decision_observations add constraint fixture_reject check (observation->>'admittedModelId' <> 'fixture/reject')`;
      await expect(
        recordAutoDecisionObservation({
          ...otherInput,
          observation: { ...observation, admittedModelId: "fixture/reject" },
        }),
      ).rejects.toThrow();
      expect(
        (
          await client`select count(*)::integer as count from auto_decision_observations where user_id = 'other'`
        )[0]?.count,
      ).toBe(0);
      expect(await recordAutoDecisionObservation(otherInput)).toBe(true);
      expect(
        (
          await client`select expires_at > now() + interval '29 days' as valid from auto_decision_observations where user_id = 'other'`
        )[0]?.valid,
      ).toBe(true);
      await client`update auto_decision_observations set expires_at = now() - interval '1 second' where user_id = 'owner'`;
      delete process.env.ENTRY_AUTO_OBSERVATION_ENABLED;
      expect(await pruneExpiredAutoDecisions()).toBe(1);
      expect(await pruneExpiredAutoDecisions()).toBe(0);
      expect(
        (await client`select count(*)::integer as count from chat_messages`)[0]
          ?.count,
      ).toBe(4);
      expect(
        (await client`select user_id from auto_decision_observations`).map(
          (row) => row.user_id,
        ),
      ).toEqual(["other"]);
      // Deleting the source message purges its linked observation without a cron.
      await client`delete from chat_messages where id = 'other-message'`;
      expect(
        (
          await client`select count(*)::integer as count from auto_decision_observations`
        )[0]?.count,
      ).toBe(0);
    } finally {
      if (prior === undefined)
        delete process.env.ENTRY_AUTO_OBSERVATION_ENABLED;
      else process.env.ENTRY_AUTO_OBSERVATION_ENABLED = prior;
      await client?.end({ timeout: 3 });
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end({ timeout: 3 });
    }
  },
  30_000,
);
