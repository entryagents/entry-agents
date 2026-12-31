import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/lib/db/schema";

const port = Number(process.env.ENTRY_TEXT_ADMISSION_TEST_PORT);
test.skipIf(!Number.isInteger(port) || port < 1 || port > 65535)(
  "actual chat admission reports zero physical VM refs for text and skips advisory VM liveness probes",
  async () => {
    const name = "text_admission_" + crypto.randomUUID().replaceAll("-", "");
    const options = {
      host: "127.0.0.1",
      port,
      user: "postgres",
      connect_timeout: 3,
    };
    const admin = postgres({ ...options, database: "postgres" });
    const client = postgres({ ...options, database: name, onnotice: () => {} });
    let created = false;
    try {
      await admin`create database ${admin(name)}`;
      created = true;
      const dir = join(import.meta.dirname, "../db/migrations");
      for (const file of (await readdir(dir))
        .filter((n) => /^\d{4}_.*\.sql$/.test(n))
        .sort())
        for (const stmt of (await readFile(join(dir, file), "utf8")).split(
          "--> statement-breakpoint",
        ))
          if (stmt.trim()) await client.unsafe(stmt);
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({
        db: drizzle(client, { schema }),
      }));
      let gone: string | null = null;
      const verifyRunState = mock(async (runId: string) =>
        runId === gone ? "gone" : "alive",
      );
      mock.module("@/lib/workflow-run-recovery", () => ({ verifyRunState }));
      const { checkAndAdmitConcurrentTurn } =
        await import("./turn-concurrency");
      await client`insert into users(id,username,plan) values ('owner','fixture','sprint_monthly')`;
      await client`insert into sessions(id,user_id,title,status,repo_owner,repo_name,lifecycle_state) values ('target','owner','fixture','completed','org','new','active')`;
      for (let i = 0; i < 6; i++) {
        await client`insert into sessions(id,user_id,title,status,lifecycle_state) values (${"s" + i},'owner','fixture','completed','active')`;
        await client`insert into chats(id,session_id,title,status,active_stream_id,run_status_updated_at) values (${"c" + i},${"s" + i},'fixture',${i % 2 ? "queued" : "running"},${"run" + i},now())`;
      }
      const scope = {
        userId: "owner",
        chatId: "incoming",
        sessionId: "target",
        workflowRunId: "incoming-run",
        planId: "sprint_monthly",
      };
      expect(await checkAndAdmitConcurrentTurn(scope)).toMatchObject({
        allowed: false,
        code: "CHAT_RUN_CONCURRENCY_REACHED",
        activeDistinctSandboxes: 0,
        sameSandboxActiveTurns: 0,
        sameChatGroupActiveTurns: 6,
      });
      expect(verifyRunState).toHaveBeenCalledTimes(6);
      gone = "run0";
      expect(await checkAndAdmitConcurrentTurn(scope)).toMatchObject({
        allowed: true,
        activeDistinctSandboxes: 0,
        sameChatGroupActiveTurns: 5,
      });
      verifyRunState.mockClear();
      for (let i = 0; i < 3; i++) {
        const state = {
          type: "boxd",
          machineId: "vm" + i,
          machineName: "vm" + i,
        };
        await client`update sessions set sandbox_state=${JSON.stringify(state)}::jsonb, lifecycle_state='active',repo_owner='org',repo_name=${"repo" + i} where id=${"s" + i}`;
      }
      expect(
        await checkAndAdmitConcurrentTurn({
          ...scope,
          planId: "builder_monthly",
        }),
      ).toMatchObject({
        allowed: false,
        code: "SANDBOX_LIMIT_REACHED",
        activeDistinctSandboxes: 3,
      });
      expect(verifyRunState).not.toHaveBeenCalled();
      // Retained state is not an occupied live reference; no VM-cap advisory.
      await client`update sessions set lifecycle_state='hibernated' where id='s0'`;
      expect(
        await checkAndAdmitConcurrentTurn({
          ...scope,
          planId: "builder_monthly",
        }),
      ).toMatchObject({
        allowed: true,
        activeDistinctSandboxes: 2,
      });
      expect(verifyRunState).not.toHaveBeenCalled();
    } finally {
      await client.end();
      if (created) await admin`drop database ${admin(name)}`;
      await admin.end();
    }
  },
);
