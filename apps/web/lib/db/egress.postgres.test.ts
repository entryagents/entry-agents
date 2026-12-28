import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";
import type { WebAgentUIMessage } from "@/app/types";
import { extractTriagePromptsFromMessages } from "@/lib/triage/deck";

// Count actual server-to-client PostgreSQL protocol bytes, excluding connection
// setup. The relay cannot leave loopback and is closed even on failure.
async function startRelay(upstreamPort: number) {
  let received = 0;
  const sockets = new Set<Socket>();
  const relay = createServer((downstream) => {
    const upstream = createConnection(upstreamPort, "127.0.0.1");
    for (const socket of [downstream, upstream]) {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    }
    downstream.on("error", () => upstream.destroy());
    upstream.on("error", () => downstream.destroy());
    downstream.once("close", () => upstream.destroy());
    upstream.once("close", () => downstream.destroy());
    upstream.on("data", (chunk) => {
      received += chunk.length;
    });
    upstream.pipe(downstream);
    downstream.pipe(upstream);
  });
  await new Promise<void>((resolve, reject) => {
    relay.once("error", reject);
    relay.listen(0, "127.0.0.1", resolve);
  });
  const address = relay.address();
  if (!address || typeof address === "string") throw new Error("No relay port");
  return {
    port: address.port,
    measure: async <T>(fn: () => PromiseLike<T>) => {
      const start = received;
      const result = await fn();
      return { result, bytes: received - start };
    },
    stop: () => {
      for (const socket of sockets) socket.destroy();
      relay.close();
    },
  };
}

// Isolated synthetic data only. Never use POSTGRES_URL for this test.
const port = Number(process.env.EGRESS_TEST_PORT);
test.skipIf(!Number.isInteger(port) || port < 1 || port > 65535)(
  "lean session queries and latest-only scoped triage preserve the full detail path",
  async () => {
    const name = "egress_" + crypto.randomUUID().replaceAll("-", "");
    const opts = {
      host: "127.0.0.1",
      port,
      user: "postgres",
      max: 1,
      connect_timeout: 3,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    const client = postgres({ ...opts, database: name, onnotice: () => {} });
    let created = false;
    let relay: Awaited<ReturnType<typeof startRelay>> | undefined;
    let wireClient: ReturnType<typeof postgres> | undefined;
    try {
      await admin`create database ${admin(name)}`;
      created = true;
      const dir = join(import.meta.dirname, "migrations");
      for (const file of (await readdir(dir))
        .filter((n) => /^\d{4}_.*\.sql$/.test(n))
        .sort()) {
        const migration = await readFile(join(dir, file), "utf8");
        for (const stmt of migration.split("--> statement-breakpoint")) {
          if (stmt.trim()) await client.unsafe(stmt);
        }
      }
      await client`insert into users (id,username) values ('u','user'),('v','other')`;
      await client`insert into sessions(id,user_id,title,status,cached_diff) values
        ('s','u','Workspace','completed',jsonb_build_object('diff',repeat('x',500000))),
        ('other','v','Other','completed',null),('arch','u','Archive','archived',null)`;
      await client`update sessions set created_at='2026-11-30' where id='arch'`;
      await client`insert into chats(id,session_id,title,updated_at) select 'c'||i, 's','chat',timestamp '2026-12-01' + i * interval '1 minute' from generate_series(0,20) i`;
      await client`insert into chats(id,session_id,title) values ('other','other','other'),('arch','arch','archive')`;
      const approval = {
        type: "tool-bash",
        toolCallId: "call",
        state: "approval-requested",
        approval: { id: "a" },
        input: { cmd: "ls" },
      };
      const question = {
        type: "tool-ask_user_question",
        state: "input-available",
        toolCallId: "q",
        input: { questions: [{ question: "OK?" }] },
      };
      const text = { type: "text", text: "x".repeat(100000) };
      const add = (
        id: string,
        chat: string,
        parts: unknown[],
        role = "assistant",
      ) =>
        client`insert into chat_messages(id,chat_id,parts,role,created_at) values (${id},${chat},${JSON.stringify(parts)}::text::jsonb,${role},'2026-12-01')`;
      await add("a", "c20", [approval]);
      await add("b", "c20", [text]);
      await client`update chat_messages set created_at='2026-12-01 00:00:01' where id='b'`;
      await add("c", "c19", [approval, text, question]);
      await add("d", "c19", [text], "user");
      await add("e", "c0", [approval]);
      await add("f", "other", [approval]);
      await add("g", "arch", [approval]);
      await client`insert into chat_messages(id,chat_id,parts,role) values ('h','c18','{"parts":[]}'::jsonb,'assistant')`;
      // Actual durable workspace identity and recovery fields must not vanish
      // with the large diff projection. The managed row is only selected
      // by the current includeAllKinds option.
      await client`update sessions set sandbox_state = '{"type":"boxd","machineId":"fixture-vm","machineName":"fixture-machine"}'::jsonb, lifecycle_state='active', lifecycle_version=7, sandbox_provisioning_run_id='fixture-run' where id='s'`;
      await client`insert into sessions(id,user_id,title,status,kind,cached_diff) values ('managed','u','Review','completed','pr_review',jsonb_build_object('diff',repeat('y',500000)))`;

      relay = await startRelay(port);
      wireClient = postgres({
        ...opts,
        database: name,
        port: relay.port,
        onnotice: () => {},
      });
      await wireClient`select 1`; // Exclude handshake.
      const statements: string[] = [];
      const db = drizzle(wireClient, {
        schema,
        logger: {
          logQuery(query: string) {
            statements.push(query);
          },
        },
      });
      mock.module("@/lib/db/client", () => ({ db }));
      const { pendingTriageRows } = await import("./triage-pending");
      const { getSessionById, getSessionsByUserId } =
        await import("./sessions");
      const { chats, sessions, chatMessages } = schema;
      // Original route SQL, all assistant history before filtering in JS.
      // Unique timestamps establish parity; a deterministic tie is tested
      // separately after this measurement.
      const oldTriage = await relay.measure(async () => {
        const recent = await db
          .select({
            chatId: chats.id,
            sessionId: sessions.id,
            sessionTitle: sessions.title,
          })
          .from(chats)
          .innerJoin(sessions, eq(chats.sessionId, sessions.id))
          .where(and(eq(sessions.userId, "u"), ne(sessions.status, "archived")))
          .orderBy(desc(chats.updatedAt))
          .limit(20);
        const all = await db
          .select({
            id: chatMessages.id,
            chatId: chatMessages.chatId,
            role: chatMessages.role,
            parts: chatMessages.parts,
            createdAt: chatMessages.createdAt,
          })
          .from(chatMessages)
          .where(
            and(
              inArray(
                chatMessages.chatId,
                recent.map((c) => c.chatId),
              ),
              eq(chatMessages.role, "assistant"),
            ),
          )
          .orderBy(desc(chatMessages.createdAt));
        const latest = new Map<string, WebAgentUIMessage>();
        for (const r of all) {
          if (!latest.has(r.chatId))
            latest.set(r.chatId, {
              id: r.id,
              role: "assistant",
              parts: Array.isArray(r.parts)
                ? (r.parts as WebAgentUIMessage["parts"])
                : [],
            });
        }
        return recent.flatMap((c) => {
          const m = latest.get(c.chatId);
          return m ? extractTriagePromptsFromMessages([m], c) : [];
        });
      });
      // The migration's original (chat_id, created_at, id) index remains
      // eligible for bounded lateral latest-message lookup. Force the tiny
      // synthetic fixture away from sequential scans solely for this plan
      // assertion; do not apply planner settings to production.
      const query = pendingTriageRows("u").toSQL();
      const plan = await wireClient.begin(async (tx) => {
        await tx`set local enable_seqscan=off`;
        return tx.unsafe(
          "EXPLAIN (FORMAT JSON) " + query.sql,
          query.params as (string | number)[],
        );
      });
      expect(JSON.stringify(plan)).toContain(
        "chat_messages_chat_id_created_at_idx",
      );
      const measuredTriage = await relay.measure(() => pendingTriageRows("u"));
      const rows = measuredTriage.result;
      const actualPrompts = rows.flatMap((row) =>
        extractTriagePromptsFromMessages(
          [
            {
              id: row.messageId,
              role: "assistant",
              parts: row.parts as WebAgentUIMessage["parts"],
            },
          ],
          row,
        ),
      );
      expect(actualPrompts).toEqual(oldTriage.result);
      expect(actualPrompts.map((p) => p.kind)).toEqual([
        "permission",
        "question",
      ]);
      expect(measuredTriage.bytes).toBeLessThan(oldTriage.bytes / 50);
      await client`update chat_messages set created_at='2026-12-01' where id='b'`;
      expect((await pendingTriageRows("u")).map((r) => r.messageId)).toEqual([
        "b",
        "c",
        "h",
      ]);
      const dynamic = {
        type: "dynamic-tool",
        toolCallId: "dynamic",
        state: "approval-requested",
        approval: { id: "dynamic-approval" },
        input: { path: "x" },
      };
      await add("malformed", "c17", [
        null,
        { state: "approval-requested" },
        { type: 123, state: "approval-requested" },
        [approval],
        { type: ["tool-bash"], state: "approval-requested" },
        { type: "tool-bash", state: ["approval-requested"] },
        dynamic,
      ]);
      const malformed = (await pendingTriageRows("u")).find(
        (r) => r.chatId === "c17",
      );
      expect(malformed?.parts).toEqual([dynamic]);
      expect(
        extractTriagePromptsFromMessages(
          [
            {
              id: "malformed",
              role: "assistant",
              parts: malformed?.parts as WebAgentUIMessage["parts"],
            },
          ],
          { chatId: "c17", sessionId: "s", sessionTitle: "Workspace" },
        ).map((p) => p.key),
      ).toEqual(["perm:c17:dynamic-approval"]);
      statements.length = 0;
      expect(rows.map((r) => r.messageId)).toEqual(["b", "c", "h"]);
      expect(rows.map((r) => r.parts)).toEqual([[], [approval, question], []]);
      expect(rows[1]?.sessionId).toBe("s");
      expect(rows[1]?.chatId).toBe("c19");
      expect(JSON.stringify(rows).length).toBeLessThan(1000);
      const measuredLean = await relay.measure(() =>
        getSessionById("s", { omitCachedDiff: true }),
      );
      const lean = measuredLean.result;
      expect(lean).not.toHaveProperty("cachedDiff");
      expect(lean?.userId).toBe("u");
      const measuredList = await relay.measure(() => getSessionsByUserId("u"));
      const list = measuredList.result;
      const allKinds = await getSessionsByUserId("u", {
        includeAllKinds: true,
      });
      expect(allKinds.map((r) => r.id).sort()).toEqual([
        "arch",
        "managed",
        "s",
      ]);
      expect(allKinds.every((r) => !("cachedDiff" in r))).toBe(true);
      expect(lean?.sandboxState).toEqual({
        type: "boxd",
        machineId: "fixture-vm",
        machineName: "fixture-machine",
      });
      expect(lean?.lifecycleState).toBe("active");
      expect(lean?.lifecycleVersion).toBe(7);
      expect(lean?.sandboxProvisioningRunId).toBe("fixture-run");
      expect(list.length).toBe(2);
      expect(list.some((s) => "cachedDiff" in s)).toBe(false);
      expect(statements.join(" ")).not.toContain('"cached_diff"');
      const measuredFull = await relay.measure(() => getSessionById("s"));
      const full = measuredFull.result;
      const oldList = await relay.measure(() =>
        db.query.sessions.findMany({
          where: and(
            eq(sessions.userId, "u"),
            eq(sessions.kind, "interactive"),
          ),
          orderBy: [desc(sessions.createdAt)],
        }),
      );
      const { cachedDiff: _cachedDiff, ...fullWithoutDiff } = full!;
      expect(lean).toEqual(fullWithoutDiff);
      expect(list).toEqual(
        oldList.result.map(({ cachedDiff: _cachedDiff, ...rest }) => rest),
      );
      expect(measuredLean.bytes).toBeLessThan(measuredFull.bytes / 50);
      expect(measuredList.bytes).toBeLessThan(oldList.bytes / 50);
      console.log(
        "PostgreSQL response bytes (synthetic, connection setup excluded)",
        JSON.stringify({
          triage: [oldTriage.bytes, measuredTriage.bytes],
          list: [oldList.bytes, measuredList.bytes],
          ownership: [measuredFull.bytes, measuredLean.bytes],
        }),
      );
      expect(full?.cachedDiff).toEqual({ diff: "x".repeat(500000) });
      expect(
        await getSessionById("missing", { omitCachedDiff: true }),
      ).toBeUndefined();
    } finally {
      await wireClient?.end();
      relay?.stop();
      await client.end();
      if (created) await admin`drop database ${admin(name)}`;
      await admin.end();
    }
  },
  30000,
);
