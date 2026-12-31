import { expect, mock, test } from "bun:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { WebAgentUIMessage } from "@/app/types";
import * as schema from "../db/schema";
import {
  prepareUserIngressBody,
  userIngressBodyMetadata,
} from "./user-ingress-body";

const port = Number(process.env.QUEUE_CONTINUITY_TEST_PORT);
test.skipIf(!Number.isSafeInteger(port) || port < 1024 || port > 65535)(
  "actual scoped direct-user acknowledgement: exact durable body, atomic queued status and concurrent collisions",
  async () => {
    const name = `entry_ingress_${crypto.randomUUID().replaceAll("-", "")}`;
    const opts = {
      host: "127.0.0.1",
      port,
      user: process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres",
      max: 8,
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
      // Disposable projection of the exact real transaction's table columns,
      // including the global message PK and scoped chat/session foreign keys.
      await sql`create table sessions(id text primary key,user_id text not null,status text not null)`;
      await sql`create table chats(id text primary key,session_id text not null references sessions(id),active_stream_id text,status text not null,run_status_updated_at timestamp not null default now())`;
      await sql`create table chat_messages(id text primary key,chat_id text not null references chats(id),role text not null,parts jsonb not null,metadata jsonb,created_at timestamp not null default now())`;
      await sql`insert into sessions values ('s1','owner','completed'),('s2','different-owner','completed'),('s3','owner','archived')`;
      await sql`insert into chats(id,session_id,status) values ('c1','s1','idle'),('c2','s1','idle'),('other','s2','idle'),('archived','s3','idle')`;
      mock.module("server-only", () => ({}));
      const db = drizzle(sql, { schema });
      mock.module("@/lib/db/client", () => ({ db }));
      const { acknowledgeDirectUserIngress } =
        await import("@/lib/db/sessions");
      const message = (id: string, text: string): WebAgentUIMessage => ({
        id,
        role: "user",
        parts: [{ type: "text", text }],
      });
      const ack = (
        msg: WebAgentUIMessage,
        scope?: { userId?: string; sessionId?: string; chatId?: string },
      ) =>
        acknowledgeDirectUserIngress({
          userId: "owner",
          sessionId: "s1",
          chatId: "c1",
          ...scope,
          body: prepareUserIngressBody(msg),
        });
      const status = async (chat: string) =>
        (await sql!`select status from chats where id=${chat}`)[0]?.status;
      const saved = async (id: string) =>
        (
          await sql!`select id,chat_id,role,parts,metadata from chat_messages where id=${id}`
        )[0];
      const reset = async (chat: string) =>
        sql!`update chats set status='idle' where id=${chat}`;
      const plan = message("p", "/plan guided frontend workflow");
      expect(await ack(plan)).toBe("inserted");
      expect(await status("c1")).toBe("queued");
      const original = await saved("p");
      expect(original?.parts.parts).toEqual(plan.parts);
      expect(original?.metadata).toEqual(
        userIngressBodyMetadata(prepareUserIngressBody(plan)),
      );
      await reset("c1");
      expect(await ack(message("p", "Build fixture"))).toBe("conflict");
      expect(await saved("p")).toEqual(original);
      expect(await status("c1")).toBe("idle");
      expect(await ack(plan)).toBe("equivalent");
      expect(await status("c1")).toBe("queued");
      expect(await ack(plan, { chatId: "c2" })).toBe("conflict");
      expect(await status("c2")).toBe("idle");
      expect(
        await ack(message("unauthorized", "fixture"), {
          chatId: "other",
          sessionId: "s2",
        }),
      ).toBe("conflict");
      expect(await saved("unauthorized")).toBeUndefined();
      expect(
        await ack(message("wrong-session", "fixture"), { sessionId: "s2" }),
      ).toBe("conflict");
      expect(
        await ack(message("archive", "fixture"), {
          sessionId: "s3",
          chatId: "archived",
        }),
      ).toBe("conflict");
      await sql`update chats set active_stream_id='fixture-run',status='running' where id='c1'`;
      expect(await ack(message("concurrent", "fixture"))).toBe("conflict");
      expect(await status("c1")).toBe("running");
      await sql`update chats set active_stream_id=null,status='idle' where id='c1'`;
      const media = (id: string, binary: string): WebAgentUIMessage => ({
        id,
        role: "user",
        parts: [
          { type: "text", text: "Inspect attachment" },
          { type: "file", data: binary } as never,
        ],
      });
      const binaryA = "A".repeat(600),
        binaryB = "B".repeat(600);
      expect(await ack(media("media", binaryA))).toBe("inserted");
      expect(await ack(media("media", binaryA))).toBe("equivalent");
      expect(await ack(media("media", binaryB))).toBe("conflict");
      const legacy = media("legacy-lossy", binaryA);
      const legacyBody = prepareUserIngressBody(legacy);
      await sql`insert into chat_messages(id,chat_id,role,parts) values (${legacy.id},'c1','user',${JSON.stringify(legacyBody.sanitized)}::jsonb)`;
      expect(await ack(legacy)).toBe("conflict");
      const old = message("legacy", "Build old fixture");
      await sql`insert into chat_messages(id,chat_id,role,parts) values (${old.id},'c1','user',${JSON.stringify(old.parts)}::jsonb)`;
      expect(await ack(old)).toBe("equivalent");
      expect(await ack(message("legacy", "Different fixture"))).toBe(
        "conflict",
      );
      await sql`insert into chat_messages(id,chat_id,role,parts) values ('not-user','c1','assistant',${JSON.stringify(message("not-user", "fixture").parts)}::jsonb)`;
      expect(await ack(message("not-user", "fixture"))).toBe("conflict");
      await sql`insert into chat_messages(id,chat_id,role,parts) values ('bad-envelope','c1','user',${JSON.stringify({ ...message("wrong-id", "fixture"), role: "assistant" })}::jsonb)`;
      expect(await ack(message("bad-envelope", "fixture"))).toBe("conflict");
      // Distinct object property order is the same JSONB body, while array
      // order or any model-affecting field difference is not.
      const reorder = {
        id: "reorder",
        role: "user",
        parts: [{ type: "text", text: "fixture", state: "done" }],
      } as WebAgentUIMessage;
      expect(await ack(reorder)).toBe("inserted");
      expect(
        await ack({
          ...reorder,
          parts: [{ state: "done", text: "fixture", type: "text" }] as never,
        }),
      ).toBe("equivalent");
      // Concurrent retries serialize on one chat and global collision across
      // chats never returns foreign payload or writes loser lifecycle.
      const race = message("race", "/plan fixture");
      const results = await Promise.all(
        Array.from({ length: 16 }, () => ack(race)),
      );
      expect(results.filter((r) => r === "inserted")).toHaveLength(1);
      expect(results.filter((r) => r === "equivalent")).toHaveLength(15);
      await reset("c1");
      await reset("c2");
      const collision = message("collision", "fixture");
      const pair = await Promise.all([
        ack(collision),
        ack(collision, { chatId: "c2" }),
      ]);
      expect(pair.sort()).toEqual(["conflict", "inserted"]);
      const winner = (await saved("collision"))?.chat_id;
      expect(await status(winner)).toBe("queued");
      expect(await status(winner === "c1" ? "c2" : "c1")).toBe("idle");
      expect(() =>
        prepareUserIngressBody(message("unsafe", "\0/plan fixture")),
      ).toThrow();
      expect(() =>
        prepareUserIngressBody({
          ...message("notice", "fixture"),
          metadata: { isCompactionNotice: true },
        }),
      ).toThrow();
      const forged = media("forged", binaryA),
        forgedBody = prepareUserIngressBody(forged);
      await sql`insert into chat_messages(id,chat_id,role,parts) values (${forged.id},'c1','user',${JSON.stringify({ ...forgedBody.sanitized, metadata: userIngressBodyMetadata(forgedBody) })}::jsonb)`;
      expect(await ack(forged)).toBe("conflict");
      const disputed = message("disputed", "/plan fixture");
      const competing = await Promise.all([
        ack(disputed),
        ack(message(disputed.id, "Build fixture")),
      ]);
      expect(competing.sort()).toEqual(["conflict", "inserted"]);
      expect(() =>
        prepareUserIngressBody({
          ...message("sanitized-notice", "/plan fixture"),
          metadata: { "isCompaction\0Notice": true } as never,
        }),
      ).toThrow();
      // Ingress acquires the session SHARE lock before the chat and INSERT.
      // Pause at real INSERT; a concurrent archive must wait until ACK
      // commits, instead of committing while a new message still queues.
      await sql`insert into sessions values ('s-race','owner','completed'),('s-first','owner','completed')`;
      await sql`insert into chats(id,session_id,status) values ('c-race','s-race','idle'),('c-first','s-first','idle')`;
      await sql.unsafe(
        "create function fixture_pause_ingress() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock(642019); return NEW; end $$",
      );
      await sql.unsafe(
        "create trigger fixture_pause_ingress before insert on chat_messages for each row when (NEW.id='archive-race') execute function fixture_pause_ingress()",
      );
      const held = await sql.reserve();
      const waitFor = async (predicate: () => Promise<boolean>) => {
        for (let i = 0; i < 200; i++) {
          if (await predicate()) return true;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return false;
      };
      await held`select pg_advisory_lock(642019)`;
      let archivedBeforeAck = false;
      let archivePromise: Promise<unknown> | undefined;
      const pending = ack(message("archive-race", "fixture"), {
        sessionId: "s-race",
        chatId: "c-race",
      });
      try {
        expect(
          await waitFor(async () =>
            Boolean(
              (
                await sql!`select exists(select 1 from pg_locks where locktype='advisory' and not granted and objid=642019) as waiting`
              )[0]?.waiting,
            ),
          ),
        ).toBe(true);
        archivePromise =
          sql`update sessions set status='archived' where id='s-race' /*fixture-archive-race*/`.then(
            (result) => {
              archivedBeforeAck = true;
              return result;
            },
          );
        expect(
          await waitFor(async () =>
            Boolean(
              (
                await sql!`select exists(select 1 from pg_stat_activity where wait_event_type='Lock' and query like '%/*fixture-archive-race*/%' and pid<>pg_backend_pid()) as waiting`
              )[0]?.waiting,
            ),
          ),
        ).toBe(true);
        expect(archivedBeforeAck).toBe(false);
        expect(
          (await sql`select status from sessions where id='s-race'`)[0]?.status,
        ).toBe("completed");
      } finally {
        await held`select pg_advisory_unlock(642019)`;
        held.release();
      }
      expect(await pending).toBe("inserted");
      await archivePromise;
      expect(await status("c-race")).toBe("queued");
      expect(
        (await sql`select status from sessions where id='s-race'`)[0]?.status,
      ).toBe("archived");
      // Reverse order: archive holds session UPDATE, then commits before
      // ingress can read/lock it. The scoped read rechecks and refuses.
      const archivist = await sql.reserve();
      await archivist`begin`;
      await archivist`update sessions set status='archived' where id='s-first'`;
      let settled = false;
      const denied = ack(message("archive-first", "fixture"), {
        sessionId: "s-first",
        chatId: "c-first",
      }).then((r) => {
        settled = true;
        return r;
      });
      try {
        expect(
          await waitFor(async () =>
            Boolean(
              (
                await sql!`select exists(select 1 from pg_stat_activity where wait_event_type='Lock' and query like '%for share%' and pid<>pg_backend_pid()) as waiting`
              )[0]?.waiting,
            ),
          ),
        ).toBe(true);
        expect(settled).toBe(false);
      } finally {
        await archivist`commit`;
        archivist.release();
      }
      expect(await denied).toBe("conflict");
      expect(await saved("archive-first")).toBeUndefined();
      expect(await status("c-first")).toBe("idle");
    } finally {
      await sql?.end({ timeout: 2 });
      if (created) await admin`drop database ${admin(name)}`;
      await admin.end({ timeout: 2 });
    }
  },
);
