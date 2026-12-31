import { expect, mock, test } from "bun:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../db/schema";
import {
  isPersistedAssistantCompactionNotice,
  restoreCheckpointHistory,
  selectPersistedContinuationOrigin,
} from "./continuation";

const port = Number(process.env.QUEUE_CONTINUITY_TEST_PORT);
test.skipIf(!Number.isSafeInteger(port) || port < 1024 || port > 65535)(
  "actual PostgreSQL persisted continuation uses ordered row identity, not stale nested ids/roles or later queued prompts",
  async () => {
    const name = `entry_continuation_origin_${crypto.randomUUID().replaceAll("-", "")}`;
    const opts = {
      host: "127.0.0.1",
      port,
      user: process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres",
      max: 1,
      connect_timeout: 3,
      idle_timeout: 0,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    let created = false;
    let sql: ReturnType<typeof postgres> | undefined;
    try {
      await admin`create database ${admin(name)}`;
      created = true;
      sql = postgres({ ...opts, database: name });
      // Isolated projection of the production chat_messages fields used by
      // real Drizzle getChatMessages; no production DB or user content.
      await sql`create table chat_messages(id text primary key,chat_id text not null,role text not null,parts jsonb not null,metadata jsonb,created_at timestamp not null)`;
      for (const [id, role, parts, metadata, at] of [
        [
          "prior-user",
          "user",
          [{ type: "text", text: "Earlier build" }],
          null,
          1,
        ],
        [
          "prior-assistant",
          "assistant",
          [{ type: "text", text: "Earlier response" }],
          null,
          2,
        ],
        [
          "plan-origin",
          "user",
          {
            id: "spoof-id",
            role: "assistant",
            parts: [{ type: "text", text: "/plan guided frontend workflow" }],
          },
          null,
          3,
        ],
        [
          "active-assistant",
          "assistant",
          {
            id: "stale-id",
            role: "user",
            parts: [{ type: "text", text: "Saved work" }],
          },
          null,
          4,
        ],
        [
          "compact_fixture",
          "assistant",
          [{ type: "text", text: "Conversation compacted (100 → 50 tokens)" }],
          {
            isCompactionNotice: true,
            compactionMeta: { preTokens: 100, postTokens: 50 },
          },
          3.5,
        ],
        [
          "later-user",
          "user",
          [{ type: "text", text: "Build another feature" }],
          null,
          6,
        ],
      ] as const) {
        await sql`insert into chat_messages(id,chat_id,role,parts,metadata,created_at) values (${id},'fixture',${role},${sql.json(parts)},${metadata ? sql.json(metadata) : null},${new Date(at * 1000)})`;
      }
      mock.module("server-only", () => ({}));
      const db = drizzle(sql, { schema });
      mock.module("@/lib/db/client", () => ({ db }));
      const { loadContinuationMessagesStep } =
        await import("@/app/workflows/chat-post-finish");
      const raw = await loadContinuationMessagesStep("fixture");
      expect(
        selectPersistedContinuationOrigin(
          raw,
          "active-assistant",
          "plan-origin",
        )?.id,
      ).toBe("plan-origin");
      const persisted = raw.filter(
        (m) => !isPersistedAssistantCompactionNotice(m),
      );
      expect(persisted.map((m) => [m.id, m.role])).toEqual([
        ["prior-user", "user"],
        ["prior-assistant", "assistant"],
        ["plan-origin", "user"],
        ["active-assistant", "assistant"],
        ["later-user", "user"],
      ]);
      expect(
        selectPersistedContinuationOrigin(persisted, "active-assistant")?.parts,
      ).toEqual([{ type: "text", text: "/plan guided frontend workflow" }]);
      const checkpoint = restoreCheckpointHistory(persisted, {
        summaryText: "Earlier context",
        compactedUpToMessageCount: 2,
        compactedUpToMessageId: "prior-assistant",
        exactBoundary: true,
      });
      expect(
        selectPersistedContinuationOrigin(
          checkpoint.messages,
          "active-assistant",
        )?.id,
      ).toBe("plan-origin");
      expect(
        selectPersistedContinuationOrigin(persisted, "stale-id"),
      ).toBeUndefined();
      expect(
        selectPersistedContinuationOrigin(persisted, "later-user"),
      ).toBeUndefined();
      expect(await loadContinuationMessagesStep("other-chat")).toEqual([]);
      // A deleted initiating user must never cause fallback across the prior
      // real assistant. Also test conflicting row versus nested metadata.
      await sql`delete from chat_messages where id='plan-origin'`;
      expect(
        selectPersistedContinuationOrigin(
          await loadContinuationMessagesStep("fixture"),
          "active-assistant",
        ),
      ).toBeUndefined();
      await sql`update chat_messages set parts=jsonb_build_object('id',id,'role',role,'parts',parts,'metadata',jsonb_build_object('isCompactionNotice',false)) where id='compact_fixture'`;
      expect(await loadContinuationMessagesStep("fixture")).toEqual([]);
      await sql`update chat_messages set metadata=null, parts=jsonb_set(parts,'{metadata}', '{"isCompactionNotice":true,"compactionMeta":{"preTokens":100,"postTokens":50}}'::jsonb) where id='compact_fixture'`;
      const legacy = await loadContinuationMessagesStep("fixture");
      expect(legacy.some(isPersistedAssistantCompactionNotice)).toBe(true);
      expect(
        selectPersistedContinuationOrigin(legacy, "active-assistant"),
      ).toBeUndefined();
    } finally {
      await sql?.end({ timeout: 2 });
      if (created) await admin`drop database ${admin(name)}`;
      await admin.end({ timeout: 2 });
    }
  },
);
