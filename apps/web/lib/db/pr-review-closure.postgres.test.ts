import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

// Explicit local fixture only; never use POSTGRES_URL or a remote database.
const port = Number(process.env.PR_CLOSURE_TEST_PORT);
test.skipIf(!Number.isInteger(port) || port < 1 || port > 65535)(
  "exact managed PR closure selects only the active owned archived closed run",
  async () => {
    const name = "pr_closure_" + crypto.randomUUID().replaceAll("-", "");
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

      await client`insert into users(id,username) values ('u','fixture'), ('other','fixture-other')`;
      await client`insert into sessions(id,user_id,title,status,kind,repo_owner,repo_name,pr_number,pr_status) values
        ('s','u','fixture','running','pr_review','acme','Repo',42,'open'),
        ('other-s','other','fixture','archived','pr_review','acme','repo',42,'merged')`;
      await client`insert into chats(id,session_id,title,status,active_stream_id) values ('c','s','fixture','running','run'), ('other-c','other-s','fixture','running','other-run')`;
      await client`insert into pr_review_runs(id,user_id,repo_owner,repo_name,pr_number,head_sha,session_id,chat_id,status,workflow_run_id)
        values ('review','u','Acme','repo',42,'head','s','c','queued',null),
        ('other-review','other','acme','repo',42,'head','other-s','other-c','running','other-run')`;
      await client`insert into automatic_pr_review_requests(id,scope_key,user_id,payload,state,review_run_id)
        values ('req','scope','u','{}','starting','review'), ('other-req','other-scope','other','{}','starting','other-review')`;
      const db = drizzle(client, { schema });
      mock.module("@/lib/db/client", () => ({ db }));
      const { isManagedReviewClosed, settleManagedReviewClosure } =
        await import("./pr-review-closure");
      const scope = {
        userId: "u",
        sessionId: "s",
        chatId: "c",
        prReviewRunId: "review",
        workflowRunId: "run",
        originWorkflowRunId: "run",
      };
      expect(await isManagedReviewClosed(scope)).toBe(false);
      // Reproduce archive webhook racing the accepted startup before launcher
      // writes workflowRunId; the chat's exact durable slot is already claimed.
      await client`update sessions set status='archived',pr_status='merged' where id='s'`;
      expect(await isManagedReviewClosed(scope)).toBe(true);
      for (const invalid of [
        { userId: "other" },
        { sessionId: "other-s" },
        { chatId: "other-c" },
        { prReviewRunId: "other-review" },
        { workflowRunId: "other-run" },
      ]) {
        expect(await isManagedReviewClosed({ ...scope, ...invalid })).toBe(
          false,
        );
      }
      await client`update pr_review_runs set status='running',workflow_run_id='run' where id='review'`;
      expect(await isManagedReviewClosed(scope)).toBe(true);
      await client`update sessions set pr_status='closed' where id='s'`;
      expect(await isManagedReviewClosed(scope)).toBe(true);
      await client`update sessions set pr_status='open' where id='s'`;
      expect(await isManagedReviewClosed(scope)).toBe(false);
      await client`update sessions set pr_status='merged',kind='automation' where id='s'`;
      expect(await isManagedReviewClosed(scope)).toBe(false);
      await client`update sessions set kind='interactive' where id='s'`;
      expect(await isManagedReviewClosed(scope)).toBe(false);
      await client`update sessions set kind='pr_review' where id='s'`;
      await client`update pr_review_runs set head_sha='issue' where id='review'`;
      expect(await isManagedReviewClosed(scope)).toBe(false);
      await client`update pr_review_runs set head_sha='head',pr_number=43 where id='review'`;
      expect(await isManagedReviewClosed(scope)).toBe(false);
      await client`update pr_review_runs set pr_number=42,repo_name='wrong' where id='review'`;
      expect(await isManagedReviewClosed(scope)).toBe(false);
      await client`update pr_review_runs set repo_name='repo',status='completed' where id='review'`;
      expect(await isManagedReviewClosed(scope)).toBe(false);
      await client`update pr_review_runs set status='running',workflow_run_id='old' where id='review'`;
      expect(await isManagedReviewClosed(scope)).toBe(false);
      expect(
        await isManagedReviewClosed({ ...scope, originWorkflowRunId: "old" }),
      ).toBe(true);
      await client`update chats set active_stream_id='newer' where id='c'`;
      expect(
        await isManagedReviewClosed({ ...scope, originWorkflowRunId: "old" }),
      ).toBe(false);

      const result = { costUsd: 0.125, durationMs: 1000 };
      // First read was true, but the newer slot now owns the review.
      expect(
        await settleManagedReviewClosure(
          { ...scope, originWorkflowRunId: "old" },
          result,
        ),
      ).toBe("ownership_conflict");
      expect(
        (
          await client`select status,active_stream_id from chats where id='c'`
        )[0],
      ).toMatchObject({ status: "running", active_stream_id: "newer" });
      expect(
        (await client`select status from pr_review_runs where id='review'`)[0]
          ?.status,
      ).toBe("running");
      // Third segment still proves its original launch ID (not immediate predecessor).
      const segment3 = {
        ...scope,
        workflowRunId: "newer",
        originWorkflowRunId: "old",
      };
      expect(await isManagedReviewClosed(segment3)).toBe(true);
      await client`update sessions set status='running',pr_status='open' where id='s'`;
      expect(await settleManagedReviewClosure(segment3, result)).toBe(
        "not_closed",
      );
      expect(
        (
          await client`select status,active_stream_id from chats where id='c'`
        )[0],
      ).toMatchObject({ status: "running", active_stream_id: "newer" });
      await client`update sessions set status='archived',pr_status='merged' where id='s'`;
      expect(await settleManagedReviewClosure(segment3, result)).toBe(
        "settled",
      );
      expect(
        (
          await client`select status,active_stream_id,last_settled_stream_id from chats where id='c'`
        )[0],
      ).toMatchObject({
        status: "cancelled",
        active_stream_id: null,
        last_settled_stream_id: "newer",
      });
      expect(
        (
          await client`select status,workflow_run_id,cost_usd,duration_ms from pr_review_runs where id='review'`
        )[0],
      ).toMatchObject({
        status: "cancelled",
        workflow_run_id: "old",
        cost_usd: "0.125000",
        duration_ms: 1000,
      });
      expect(
        (
          await client`select state from automatic_pr_review_requests where id='req'`
        )[0]?.state,
      ).toBe("consumed");
      expect(
        (
          await client`select state from automatic_pr_review_requests where id='other-req'`
        )[0]?.state,
      ).toBe("starting");
      expect(await settleManagedReviewClosure(segment3, result)).toBe(
        "settled",
      );
      expect(
        await settleManagedReviewClosure(
          { ...segment3, workflowRunId: "different" },
          result,
        ),
      ).toBe("ownership_conflict");
    } finally {
      await client.end();
      if (created) await admin`drop database ${admin(name)}`;
      await admin.end();
    }
  },
  30_000,
);
