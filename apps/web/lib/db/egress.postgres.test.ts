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
      const {
        getChatById,
        getChatsBySessionId,
        getChatSummariesBySessionId,
        getSessionById,
        getSessionsByUserId,
      } = await import("./sessions");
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
      // A real rich queue is consumed only by the dedicated per-chat queue
      // query. Sibling summaries/hydration and repeated status polls must not
      // drag these payloads along. Text and attachment parts are synthetic.
      const queue = Array.from({ length: 20 }, (_item, i) => ({
        id: "fixture-queued-" + i,
        text: "q".repeat(8_000),
        payload: {
          parts: [
            { type: "text", text: "q".repeat(8_000) },
            ...(i < 3
              ? [
                  {
                    type: "file",
                    mediaType: "application/octet-stream",
                    url:
                      "data:application/octet-stream;base64," +
                      "A".repeat(128_000),
                  },
                ]
              : []),
          ],
        },
        createdAt: "2026-12-01T00:00:00Z",
      }));
      const beforeQueue = await getChatSummariesBySessionId("s", "u");
      await client`update chats set queued_prompts=${JSON.stringify(queue)}::jsonb where id in ('c20','c19')`;
      await client`update chats set queued_prompts=${JSON.stringify(queue)}::jsonb where id = 'other'`;
      statements.length = 0;
      const summaryMeasurement = await relay.measure(() =>
        getChatSummariesBySessionId("s", "u"),
      );
      const rowsWithQueue = summaryMeasurement.result;
      const summarySql = statements.join(" ");
      const baselineQueue = process.env.EGRESS_QUEUE_BASELINE === "1";
      expect(summarySql.includes('"queued_prompts"')).toBe(baselineQueue);
      expect(
        rowsWithQueue.every((row) => "queuedPrompts" in row === baselineQueue),
      ).toBe(true);
      const stripQueue = (row: object) => {
        const { queuedPrompts: _unused, ...rest } = row as typeof row & {
          queuedPrompts?: unknown;
        };
        return rest;
      };
      expect(rowsWithQueue.map(stripQueue)).toEqual(
        beforeQueue.map(stripQueue),
      );
      expect(rowsWithQueue.some((row) => row.id === "other")).toBe(false);
      // Same JSON envelope as authenticated list GET; no browser compression
      // assumptions. This also represents data entering the initial RSC prop.
      const jsonBytes = Buffer.byteLength(
        await Response.json({
          chats: rowsWithQueue,
          defaultModelId: "fixture-model",
        }).text(),
      );
      console.log(
        "Chat summary queued payload measurement",
        JSON.stringify({
          baselineQueue,
          count: rowsWithQueue.length,
          protocolBytes: summaryMeasurement.bytes,
          jsonBytes,
        }),
      );
      expect((await getChatById("c20"))?.queuedPrompts).toEqual(queue);
      expect((await getChatById("c19"))?.queuedPrompts).toEqual(queue);
      expect((await getChatById("other"))?.queuedPrompts).toEqual(queue);
      // The existing-chat metadata/body reads each need only the chat's
      // metadata, not the payload that its dedicated queue endpoint hydrates.
      const fullChatPageRead = await relay.measure(() => getChatById("c20"));
      statements.length = 0;
      const leanChatPageRead = await relay.measure(() =>
        getChatById("c20", { omitQueuedPrompts: true }),
      );
      expect(statements.join(" ")).not.toContain('"queued_prompts"');
      if (!fullChatPageRead.result) throw new Error("Fixture chat missing");
      const { queuedPrompts: _unusedQueue, ...expectedPageMetadata } =
        fullChatPageRead.result;
      expect(leanChatPageRead.result).toEqual(expectedPageMetadata);
      expect(leanChatPageRead.result).not.toHaveProperty("queuedPrompts");
      expect(leanChatPageRead.bytes).toBeLessThan(fullChatPageRead.bytes / 100);
      const fullPageJson = Buffer.byteLength(
        JSON.stringify(fullChatPageRead.result),
      );
      const leanPageJson = Buffer.byteLength(
        JSON.stringify(leanChatPageRead.result),
      );
      expect(leanPageJson).toBeLessThan(fullPageJson / 100);
      expect((await getChatById("c20"))?.queuedPrompts).toEqual(queue);
      console.log(
        "Chat first-paint metadata payload measurement",
        JSON.stringify({
          fullProtocolBytes: fullChatPageRead.bytes,
          leanProtocolBytes: leanChatPageRead.bytes,
          fullPageJson,
          leanPageJson,
        }),
      );
      // Active-stream lifecycle checks must not transfer large queued prompts
      // and must still see every non-null stream pointer in this session.
      await client`update chats set active_stream_id='wrun-c20' where id='c20'`;
      await client`update chats set active_stream_id='wrun-c19' where id='c19'`;
      await client`update chats set active_stream_id='wrun-other' where id='other'`;
      const fullStreamRead = await relay.measure(() =>
        getChatsBySessionId("s"),
      );
      statements.length = 0;
      const leanStreamRead = await relay.measure(() =>
        getChatsBySessionId("s", { activeStreamsOnly: true }),
      );
      expect(leanStreamRead.result).toEqual(
        fullStreamRead.result
          .filter((row) => row.activeStreamId !== null)
          .map(({ id, activeStreamId }) => ({ id, activeStreamId })),
      );
      expect(leanStreamRead.result).toHaveLength(2);
      expect(statements.join(" ")).not.toContain('"queued_prompts"');
      expect(leanStreamRead.bytes).toBeLessThan(fullStreamRead.bytes / 100);
      console.log(
        "Active sandbox stream check bytes",
        JSON.stringify({
          full: fullStreamRead.bytes,
          lean: leanStreamRead.bytes,
        }),
      );
      await client`update chats set active_stream_id=null where id in ('c20','c19','other')`;
      // Actual GET and actual DB authorization guard. Only the authenticated
      // session identity and preferences are synthetic; no provider is called.
      let viewer: string | null = "u";
      mock.module("server-only", () => ({}));
      mock.module("@/lib/session/get-server-session", () => ({
        getServerSession: async () =>
          viewer ? { user: { id: viewer }, authProvider: "vercel" } : undefined,
      }));
      mock.module("@/lib/db/user-preferences", () => ({
        getUserPreferences: async () => ({ defaultModelId: "fixture-model" }),
      }));
      mock.module("@/lib/botid", () => ({
        checkSelfhostBotProtection: async () => {
          throw new Error("Fixture denies mutations");
        },
      }));
      const { GET } =
        await import("@/app/api/sessions/[sessionId]/chats/route");
      const request = new Request("http://127.0.0.1/api/sessions/s/chats");
      const routeContext = { params: Promise.resolve({ sessionId: "s" }) };
      const ownedResponse = await GET(request, routeContext);
      expect(ownedResponse.status).toBe(200);
      const ownedBody = await ownedResponse.text();
      expect(Buffer.byteLength(ownedBody)).toBe(jsonBytes);
      expect(ownedBody).toBe(
        JSON.stringify({
          chats: rowsWithQueue,
          defaultModelId: "fixture-model",
        }),
      );
      viewer = "v";
      expect((await GET(request, routeContext)).status).toBe(403);
      viewer = null;
      expect((await GET(request, routeContext)).status).toBe(401);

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
