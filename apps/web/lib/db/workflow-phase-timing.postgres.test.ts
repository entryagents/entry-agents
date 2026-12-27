import { expect, mock, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

const rawPort = process.env.PHASE_TIMING_TEST_PORT;
const parsed = rawPort && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
const port = parsed > 0 && parsed <= 65535 ? parsed : 0;

test.skipIf(!port)(
  "real local migration and aggregate writes preserve unknown old rows and measured errors",
  async () => {
    const name = `phase_timing_${crypto.randomUUID().replaceAll("-", "")}`;
    const opts = {
      host: "127.0.0.1",
      port,
      user: "postgres",
      connect_timeout: 3,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    const clients: ReturnType<typeof postgres>[] = [];
    let created = false;
    try {
      await admin`create database ${admin(name)}`;
      created = true;
      const sql = postgres({ ...opts, database: name });
      clients.push(sql);
      for (const statement of (
        await readFile(
          join(import.meta.dirname, "migrations/0079_large_junta.sql"),
          "utf8",
        )
      ).split("--> statement-breakpoint")) {
        if (statement.trim()) await sql.unsafe(statement);
      }
      await sql`insert into workflow_run_telemetry(id, workflow_run_id, chat_id, session_id, user_id) values ('old','old','fixture','fixture','fixture')`;
      await sql.unsafe(
        await readFile(
          join(
            import.meta.dirname,
            "migrations/0111_workflow_phase_timing.sql",
          ),
          "utf8",
        ),
      );
      mock.module("@/lib/db/client", () => ({ db: drizzle(sql, { schema }) }));
      const { recordWorkflowRunTelemetry } =
        await import("./workflow-telemetry");
      const base = {
        workflowRunId: "new",
        chatId: "fixture",
        sessionId: "fixture",
        userId: "fixture",
        modelId: null,
        segmentIndex: 0,
        llmSteps: 1,
        totalStepCalls: 1,
        estimatedEvents: 6,
        retryRecoveries: 0,
        totalSerializedBytes: 0,
        maxStepInputBytes: 0,
        durationMs: 100,
        finishReason: "stop",
        stepCountsJson: { runAgentStep: 1 },
      };
      const measured = {
        version: 1 as const,
        measuredAttempts: 1,
        wallMs: 90,
        phases: {
          model_open: 40,
          persist_result: 20,
          cleanup_dependencies: 30,
        },
      };
      await recordWorkflowRunTelemetry({ ...base, phaseTimingJson: measured });
      await recordWorkflowRunTelemetry({ ...base, finishReason: "error" });
      const rows =
        await sql`select workflow_run_id as id, phase_timing_json as timing, finish_reason as finish from workflow_run_telemetry order by id`;
      expect([...rows]).toEqual([
        { id: "new", timing: measured, finish: "error" },
        { id: "old", timing: null, finish: "unknown" },
      ]);
      await recordWorkflowRunTelemetry({
        ...base,
        finishReason: "error",
        phaseTimingJson: { ...measured, measuredAttempts: 2 },
      });
      const after =
        await sql`select count(*)::int as count, max((phase_timing_json->>'measuredAttempts')::int) as attempts from workflow_run_telemetry where workflow_run_id='new'`;
      expect([...after]).toEqual([{ count: 1, attempts: 2 }]);
    } finally {
      await Promise.allSettled(
        clients.map((client) => client.end({ timeout: 2 })),
      );
      if (created) await admin`drop database ${admin(name)} with (force)`;
      await admin.end({ timeout: 2 });
    }
  },
  60000,
);
